// The query role's stored traces for the fake server: `GET /traces`, `/traces/timeline`,
// `/traces/shapes` and `/traces/facets`, and `GET /spans`, `/spans/timeline` and `/spans/attributes`,
// over seeded rows, with the API's filters, order, cursor and limits (internal/analytics/query/traces.go,
// trace_search.go, trace_timeline.go, trace_shapes.go, trace_facets.go, span_list.go and span_attrs.go).
// Unlike the API, it takes a custom window as it is, not widened to whole buckets, and a cursor must be
// that of a row it still holds. `fake-identity.ts` checks the user and the project first. Types only are
// imported, because Node runs this file as it is.
import type { SpanAttributes, SpanList, SpanListRow, SpanTimeline, TraceFacet, TraceRow, TraceShape, TraceTimeline } from "../src/lib/identity.ts";

/** One stored span of a seeded trace; what it leaves out is empty. */
export interface FakeSpan {
  name: string;
  span_id?: string;
  kind?: string;
  service_name?: string;
  duration_ms?: number;
  status?: "ok" | "error" | "unset";
  dep_kind?: string;
  attributes?: Record<string, string>;
}

/** A seeded trace: the list's row, plus the apps and spans the filters look at. */
export type FakeTrace = Partial<TraceRow> & { trace_id: string; app_ids?: string[]; stored_spans?: FakeSpan[] };

/** The reads a test can make fail or wait: `more` is the list with a cursor, `check` its 7-day check. */
export type TraceReadName = "list" | "more" | "check" | "timeline" | "shapes" | "facets" | "spans" | "spanTimeline" | "attributes";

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
/** The bucket widths of a timeline in seconds, finest first; one is picked that draws at most 100 bars. */
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

/** The buckets from `from` to `to`, each with what of `items` started in it, and the totals. */
function overTime(items: readonly { at: number; failed: boolean; ms: number }[], from: number, to: number) {
  const bucket_seconds = STEPS.find((n) => (to - from) / 1000 <= n * 100) ?? 86_400;
  const step = bucket_seconds * 1000;
  const buckets: { ts: string; n: number; ok: number; failed: number }[] = [];
  for (let t = Math.floor(from / step) * step; t < to; t += step) {
    const here = items.filter((x) => x.at >= t && x.at < t + step);
    const failed = here.filter((x) => x.failed).length;
    buckets.push({ ts: new Date(t).toISOString(), n: here.length, ok: here.length - failed, failed });
  }
  const ms = items.map((x) => x.ms).sort((a, b) => a - b);
  const quantile = (q: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))] ?? 0;
  return { bucket_seconds, buckets, total: items.length, failed: items.filter((x) => x.failed).length, p50_ms: quantile(0.5), p95_ms: quantile(0.95) };
}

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

/** The stored spans of a trace, a millisecond after one another. */
const spansOf = (t: FakeTrace): SpanListRow[] => {
  const r = rowOf(t);
  return (t.stored_spans ?? []).map((s, i) => ({
    span_id: s.span_id ?? `${r.trace_id.slice(-12)}${(i + 1).toString(16).padStart(4, "0")}`,
    trace_id: r.trace_id,
    parent_span_id: "",
    start: new Date(Date.parse(r.start) + i).toISOString(),
    duration_ms: s.duration_ms ?? 0,
    name: s.name,
    service: s.service_name ?? r.services[0] ?? "",
    kind: s.kind ?? "internal",
    dep_kind: s.dep_kind ?? "",
    error: s.status === "error",
    root_method: r.method,
    root_path: r.path,
    environment: r.environment,
  }));
};

type Attributes = Record<string, string>;
/** The stored spans of a trace with their attributes, which the lists leave out. */
const storedOf = (t: FakeTrace) => spansOf(t).map((row, i) => ({ row, attributes: t.stored_spans?.[i].attributes ?? {} }));

/** Whether a span meets every `key:op:value` condition; null when one cannot be read. */
function attrTest(raw: readonly string[]): ((a: Attributes) => boolean) | null {
  const tests: ((a: Attributes) => boolean)[] = [];
  for (const r of raw) {
    const [, key, op, value = ""] = /^([\w.\-/@]{1,128}):([^:]*)(?::([\s\S]*))?$/.exec(r) ?? [];
    if (!key || (op !== "exists" && !value)) return null;
    // As in the API, a span without the key has the value "".
    if (op === "exists") tests.push((a) => key in a);
    else if (op === "eq") tests.push((a) => (a[key] ?? "") === value);
    else if (op === "neq") tests.push((a) => (a[key] ?? "") !== value);
    else if (op === "contains") tests.push((a) => (a[key] ?? "").toLowerCase().includes(value.toLowerCase()));
    else return null;
  }
  return raw.length > 10 ? null : (a) => tests.every((t) => t(a));
}

type Sorted = { duration_ms: number; start: string };
const encode = (sort: string, r: Sorted, id: string) => Buffer.from(`${sort}:${r.duration_ms}:${Date.parse(r.start)}:${id}`).toString("base64url");

/** One page of `all` in the asked order; null when the cursor is not one of its rows. */
function pageOf<T extends Sorted>(all: T[], idOf: (row: T) => string, p: URLSearchParams): { page: T[]; next_cursor: string } | null {
  const sort = p.get("sort") || "latest";
  const latest = (a: T, b: T) => Date.parse(b.start) - Date.parse(a.start) || idOf(a).localeCompare(idOf(b));
  const listed = [...all].sort((a, b) => (sort === "slowest" ? b.duration_ms - a.duration_ms : 0) || latest(a, b));
  const cursor = p.get("cursor");
  const skip = cursor ? listed.findIndex((r) => encode(sort, r, idOf(r)) === cursor) + 1 : 0;
  if (cursor && !skip) return null;
  const limit = Number(p.get("limit") || 50);
  const page = listed.slice(skip, skip + limit);
  return { page, next_cursor: skip + limit < listed.length ? encode(sort, page[page.length - 1], idOf(page[page.length - 1])) : "" };
}

const nameOfRead = (path: string, p: URLSearchParams): TraceReadName => {
  if (path.endsWith("/spans/timeline")) return "spanTimeline";
  if (path.endsWith("/spans/attributes")) return "attributes";
  if (path.endsWith("/spans")) return "spans";
  if (path.endsWith("/timeline")) return "timeline";
  if (path.endsWith("/shapes")) return "shapes";
  if (path.endsWith("/facets")) return "facets";
  return p.get("cursor") ? "more" : p.get("limit") === "1" ? "check" : "list";
};

export async function tracesAnswer(path: string, p: URLSearchParams): Promise<Answer> {
  const { rows = [], fail = [], delay_ms: delays = {} } = seed;
  const get = (key: string) => p.get(key) ?? "";
  const read = nameOfRead(path, p);
  reads.push({ read, query: Object.fromEntries([...p].filter(([k]) => k !== "project")) });
  // Taken before the wait, so a test can change what the next read does while this one waits.
  const wait = delays[read] ?? 0;
  if (wait) await new Promise((done) => setTimeout(done, wait));
  if (fail.includes(read)) return { status: 503, code: "unavailable" };

  const to = Date.parse(get("to")) || Date.now() + 1000;
  const from = Date.parse(get("from")) || to - (RANGE_MS[get("range")] ?? RANGE_MS["24h"]);
  const window = { range: get("range") || "24h", from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  const min = Number(get("min_duration_ms"));
  const max = Number(get("max_duration_ms"));
  if (max > 0 && max <= min) return { status: 422, code: "validation_failed" };
  // The values of one key leave out that key's own conditions, so its other values stay listed.
  const attrs = p.getAll("attr").filter((a) => read !== "attributes" || !get("key") || !a.startsWith(`${get("key")}:`));
  const hasAttrs = attrTest(attrs);
  if (!hasAttrs) return { status: 422, code: "validation_failed" };
  const lasts = (ms: number) => ms >= min && (!max || ms < max);
  const holds = (text: string, part: string) => text.toLowerCase().includes(part.trim().toLowerCase());

  if (read === "shapes") {
    const ids = p.getAll("trace_id");
    const traces = rows.filter((t) => ids.includes(t.trace_id)).map((t): TraceShape => {
      const r = rowOf(t);
      const spans = spansOf(t).map((s, i) => ({ span_id: s.span_id, parent_id: "", service: s.service, app_id: t.app_ids?.[0] ?? "", kind: s.kind, dep_kind: s.dep_kind, name: s.name, start_ms: i, duration_ms: s.duration_ms, error: s.error }));
      return { trace_id: r.trace_id, start: r.start, duration_ms: r.duration_ms, spans, truncated: false };
    });
    return { status: 200, body: { traces } };
  }

  /** The rows in the window that every filter but those of `without` lets through. */
  const matching = (without: readonly string[] = []) => {
    const ask = (key: string) => (without.includes(key) ? "" : get(key));
    return rows.filter((t) => {
      const r = rowOf(t);
      const at = Date.parse(r.start);
      // One stored span meets all the span conditions together.
      const isSpan = ({ row: s, attributes }: { row: SpanListRow; attributes: Attributes }) =>
        hasAttrs(attributes) && (!get("span_kind") || s.kind === get("span_kind")) && (!get("dep_kind") || s.dep_kind === get("dep_kind")) && holds(s.name, get("span_name")) && (!get("span_service") || s.service === get("span_service"));
      const bySpan = attrs.length > 0 || ["span_kind", "dep_kind", "span_name", "span_service"].some((key) => get(key));
      return (
        at >= from && at < to &&
        (!get("env") || r.environment === get("env")) &&
        (!ask("app") || (t.app_ids ?? []).includes(ask("app"))) &&
        (!ask("method") || r.method === ask("method").toUpperCase()) &&
        (!ask("path") || r.path === ask("path")) &&
        (!get("consumer") || r.consumer_id === get("consumer")) &&
        (!ask("kind") || r.kind === ask("kind")) &&
        (!ask("status") || r.errors > 0 === (ask("status") === "error")) &&
        lasts(r.duration_ms) &&
        (!bySpan || storedOf(t).some(isSpan))
      );
    });
  };

  if (read === "spans" || read === "spanTimeline" || read === "attributes") {
    const stored = rows
      .filter((t) => !get("app") || (t.app_ids ?? []).includes(get("app")))
      .flatMap(storedOf)
      .filter(({ row: s, attributes }) => {
        const at = Date.parse(s.start);
        return (
          hasAttrs(attributes) &&
          at >= from && at < to &&
          (!get("env") || s.environment === get("env")) &&
          (!get("service") || s.service === get("service")) &&
          holds(s.name, get("name")) &&
          (!get("span_kind") || s.kind === get("span_kind")) &&
          (!get("dep_kind") || s.dep_kind === get("dep_kind")) &&
          // The chart counts both outcomes, whichever is asked for.
          (read === "spanTimeline" || !get("status") || s.error === (get("status") === "error")) &&
          (!get("method") || s.root_method === get("method")) &&
          (!get("path") || s.root_path === get("path")) &&
          lasts(s.duration_ms)
        );
      });
    if (read === "attributes") {
      const key = get("key");
      const counts = new Map<string, number>();
      for (const { attributes } of stored) for (const v of key ? (key in attributes ? [attributes[key].slice(0, 200)] : []) : Object.keys(attributes)) if (holds(v, get("q"))) counts.set(v, (counts.get(v) ?? 0) + 1);
      const values = [...counts].map(([value, spans]) => ({ value, spans })).sort((a, b) => b.spans - a.spans || a.value.localeCompare(b.value));
      return { status: 200, body: { ...window, key, values: values.slice(0, Number(get("limit") || 20)), sampled: false } satisfies SpanAttributes };
    }
    const found = stored.map((s) => s.row);
    if (read === "spanTimeline") {
      const { buckets, ...totals } = overTime(found.map((s) => ({ at: Date.parse(s.start), failed: s.error, ms: s.duration_ms })), from, to);
      return { status: 200, body: { ...window, ...totals, buckets: buckets.map(({ n, ...b }) => ({ ...b, spans: n })) } satisfies SpanTimeline };
    }
    const listed = pageOf(found, (s) => s.span_id, p);
    if (!listed) return { status: 422, code: "validation_failed" };
    return { status: 200, body: { ...window, total: found.length, spans: listed.page, next_cursor: listed.next_cursor } satisfies SpanList };
  }

  if (read === "facets") {
    const field = get("field") as TraceFacet["field"];
    // The field's own filter is left out, so its other values keep their counts.
    const own = { status: ["status"], kind: ["kind"], app: ["app"], endpoint: ["method", "path"] }[field];
    if (!own) return { status: 422, code: "validation_failed" };
    const counts = new Map<string, number>();
    for (const t of matching(own)) {
      const r = rowOf(t);
      const values = field === "status" ? [r.errors > 0 ? "error" : "ok"] : field === "kind" ? [r.kind] : field === "app" ? (t.app_ids ?? []) : [r.path && `${r.method} ${r.path}`];
      for (const v of values) if (v && holds(v, get("q"))) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    const limit = Number(get("limit") || 10);
    const all = [...counts].map(([value, traces]) => ({ value, traces })).sort((a, b) => b.traces - a.traces || a.value.localeCompare(b.value));
    return { status: 200, body: { ...window, field, values: all.slice(0, limit), has_more: all.length > limit } satisfies TraceFacet & typeof window };
  }

  const found = matching().map(rowOf);
  if (read === "timeline") {
    const { buckets, ...totals } = overTime(found.map((r) => ({ at: Date.parse(r.start), failed: r.errors > 0, ms: r.duration_ms })), from, to);
    return { status: 200, body: { ...window, ...totals, buckets: buckets.map(({ n, ...b }) => ({ ...b, traces: n })) } satisfies TraceTimeline };
  }
  const listed = pageOf(found, (r) => r.trace_id, p);
  if (!listed) return { status: 422, code: "validation_failed" };
  return { status: 200, body: { ...window, total: found.length, traces: listed.page, next_cursor: listed.next_cursor } };
}
