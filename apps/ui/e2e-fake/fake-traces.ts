// The query role's stored traces for the fake server: `GET /traces`, `/traces/histogram` and
// `/traces/spans` over seeded rows, with the API's filters, order, cursor and limits
// (internal/analytics/query/traces.go and trace_search.go). `fake-identity.ts` checks the user and
// the project first. Types only are imported, because Node runs this file as it is.
import type { SpanSearchRow, TraceHistogram, TraceRow } from "../src/lib/identity.ts";

/** One stored span of a seeded trace; what it leaves out is empty. */
export interface FakeSpan {
  name: string;
  span_id?: string;
  kind?: string;
  service_name?: string;
  duration_ms?: number;
  status?: "ok" | "error" | "unset";
  dep_kind?: string;
  dep_system?: string;
  dep_target?: string;
}

/** A seeded trace: the list's row, plus the apps and spans the filters look at. */
export type FakeTrace = Partial<TraceRow> & { trace_id: string; app_ids?: string[]; stored_spans?: FakeSpan[] };

/** The reads a test can make fail or wait: `more` is the list with a cursor, `check` its 7-day check. */
export type TraceReadName = "list" | "more" | "check" | "histogram" | "spans";

export interface TraceSeed {
  rows?: FakeTrace[];
  fail?: TraceReadName[];
  delay_ms?: Partial<Record<TraceReadName, number>>;
  /** The project's apps cannot be read (`GET /project` answers 503). */
  apps_down?: boolean;
}

let seed: TraceSeed = {};
let reads: { read: TraceReadName; query: Record<string, string> }[] = [];

/** Replaces every seeded trace, failure and delay, and forgets the reads; `{}` is a project without traces. */
export function seedTraces(next: TraceSeed): void {
  seed = next;
  reads = [];
}
/** The reads answered (or failed) since the last seed, oldest first, without `project`. */
export const traceReads = () => reads;
export const traceAppsDown = () => seed.apps_down === true;

type Answer = { status: 200; body: unknown } | { status: 422 | 503; code: string };

const RANGE_MS: Record<string, number> = { "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000, "7d": 604_800_000 };
const BOUNDS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000];

const rowOf = ({ app_ids: _apps, stored_spans: spans = [], ...r }: FakeTrace): TraceRow => ({
  start: new Date().toISOString(),
  duration_ms: 0,
  spans: spans.length,
  errors: spans.filter((s) => s.status === "error").length,
  has_root: true,
  root_name: "",
  root_status_code: 0,
  kind: "request",
  reason: "",
  job_name: "",
  method: "",
  path: "",
  consumer_id: "",
  environment: "production",
  services: [],
  db_calls: spans.filter((s) => s.dep_kind === "db").length,
  db_ms: 0,
  http_calls: spans.filter((s) => s.dep_kind === "http").length,
  http_ms: 0,
  ...r,
});

const encode = (sort: string, r: TraceRow) => Buffer.from(`${sort}:${r.duration_ms}:${Date.parse(r.start)}:${r.trace_id}`).toString("base64url");

export async function tracesAnswer(path: string, p: URLSearchParams): Promise<Answer> {
  const { rows = [], fail = [], delay_ms: delays = {} } = seed;
  const get = (key: string) => p.get(key) ?? "";
  const read: TraceReadName = path.endsWith("/histogram") ? "histogram" : path.endsWith("/spans") ? "spans" : get("cursor") ? "more" : get("limit") === "1" ? "check" : "list";
  reads.push({ read, query: Object.fromEntries([...p].filter(([k]) => k !== "project")) });
  // Taken before the wait, so a test can change what the next read does while this one waits.
  const wait = delays[read] ?? 0;
  if (wait) await new Promise((done) => setTimeout(done, wait));
  if (fail.includes(read)) return { status: 503, code: "unavailable" };

  const to = Date.parse(get("to")) || Date.now() + 1000;
  const from = Date.parse(get("from")) || to - (RANGE_MS[get("range")] ?? RANGE_MS["24h"]);
  const inScope = (t: FakeTrace, r: TraceRow) => {
    const at = Date.parse(r.start);
    return at >= from && at < to && (!get("env") || r.environment === get("env")) && (!get("app") || (t.app_ids ?? []).includes(get("app")));
  };
  const isSpan = (s: FakeSpan) => (!get("span_kind") || s.kind === get("span_kind")) && (!get("dep_kind") || s.dep_kind === get("dep_kind"));
  const window = { range: get("range") || "24h", from: new Date(from).toISOString(), to: new Date(to).toISOString() };

  if (read === "spans") {
    const name = get("name").trim().toLowerCase();
    if (!name && !get("span_kind") && !get("dep_kind")) return { status: 422, code: "validation_failed" };
    const limit = Number(get("limit") || 50);
    const found = rows.flatMap((t): SpanSearchRow[] => {
      const r = rowOf(t);
      if (!inScope(t, r)) return [];
      const hits = (t.stored_spans ?? []).filter((s) => isSpan(s) && s.name.toLowerCase().includes(name) && (!get("status") || (s.status === "error") === (get("status") === "error")));
      if (!hits.length) return [];
      const ms = (s: FakeSpan) => s.duration_ms ?? 0;
      const slowest = hits.reduce((a, b) => (ms(b) > ms(a) ? b : a));
      return [
        {
          trace_id: r.trace_id,
          matches: hits.length,
          errors: hits.filter((s) => s.status === "error").length,
          first: r.start,
          total_ms: hits.reduce((n, s) => n + ms(s), 0),
          method: r.method,
          path: r.path,
          span_id: slowest.span_id ?? "00f067aa0ba902b7",
          name: slowest.name,
          kind: slowest.kind ?? "internal",
          service_name: slowest.service_name ?? r.services[0] ?? "",
          duration_ms: ms(slowest),
          status: slowest.status ?? "ok",
          dep_kind: slowest.dep_kind ?? "",
          dep_system: slowest.dep_system ?? "",
          dep_target: slowest.dep_target ?? "",
          dep_operation: "",
        },
      ];
    });
    found.sort((a, b) => b.duration_ms - a.duration_ms || a.trace_id.localeCompare(b.trace_id));
    return { status: 200, body: { ...window, searched: "stored_spans", traces: found.slice(0, limit), more: found.length > limit } };
  }

  const matching = rows.flatMap((t) => {
    const r = rowOf(t);
    const ok =
      inScope(t, r) &&
      (!get("method") || r.method === get("method").toUpperCase()) &&
      (!get("path") || r.path === get("path")) &&
      (!get("consumer") || r.consumer_id === get("consumer")) &&
      (!get("kind") || r.kind === get("kind")) &&
      (!get("status") || r.errors > 0 === (get("status") === "error")) &&
      ((!get("span_kind") && !get("dep_kind")) || (t.stored_spans ?? []).some(isSpan));
    return ok ? [r] : [];
  });
  if (read === "histogram") {
    const buckets = BOUNDS.map((min_ms, i) => {
      const max_ms = BOUNDS[i + 1] ?? null;
      return { min_ms, max_ms, traces: matching.filter((r) => r.duration_ms >= min_ms && (max_ms === null || r.duration_ms < max_ms)).length };
    });
    return { status: 200, body: { ...window, total: matching.length, buckets } satisfies TraceHistogram };
  }

  const min = Number(get("min_duration_ms"));
  const max = Number(get("max_duration_ms"));
  if (max > 0 && max <= min) return { status: 422, code: "validation_failed" };
  const sort = get("sort") || "latest";
  const latest = (a: TraceRow, b: TraceRow) => Date.parse(b.start) - Date.parse(a.start) || a.trace_id.localeCompare(b.trace_id);
  const listed = matching.filter((r) => r.duration_ms >= min && (!max || r.duration_ms < max)).sort((a, b) => (sort === "slowest" ? b.duration_ms - a.duration_ms : 0) || latest(a, b));
  let skip = 0;
  if (get("cursor")) {
    skip = listed.findIndex((r) => encode(sort, r) === get("cursor")) + 1;
    if (!skip) return { status: 422, code: "validation_failed" };
  }
  const limit = Number(get("limit") || 50);
  const page = listed.slice(skip, skip + limit);
  const next_cursor = skip + limit < listed.length ? encode(sort, page[page.length - 1]) : "";
  return { status: 200, body: { ...window, total: listed.length, traces: page, next_cursor } };
}
