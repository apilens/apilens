// The query role's reads of one trace for the fake server: `GET /traces/{trace_id}/summary`,
// `/spans`, `/spans/{span_id}` and `/search`, and `GET /logs/{id}`, over seeded traces, with the
// API's limits, order, start time rule and 404s (internal/analytics/query/trace_*.go and
// logs_detail.go). `fake-identity.ts` checks the user and the project first. Types only are
// imported, because Node runs this file as it is.
import type { LightLog, LightSpan, LogDetail, LogRow, TracePerformanceFinding, TraceRequest, TraceAttribution, TraceSpan, TraceSummary } from "../src/lib/identity.ts";

/** One stored span; what it leaves out is empty. */
export type FakeTraceSpan = Partial<TraceSpan> & { span_id: string; dep_kind?: LightSpan["dep_kind"] };
/** One stored log. `exception` makes it an apilens.exception log. */
export type FakeTraceLog = Partial<LogRow> & { id: string; exception?: boolean } & Partial<Pick<LogDetail, "attributes" | "payload" | "code" | "release">>;

export interface FakeOneTrace {
  trace_id: string;
  spans?: FakeTraceSpan[];
  logs?: FakeTraceLog[];
  requests?: (Partial<TraceRequest> & { id: string })[];
  attribution?: Partial<TraceAttribution>;
  findings?: TracePerformanceFinding[];
}

export type OneTraceRead = "summary" | "spans" | "span" | "search" | "log";
/** A read, or only the ones around a start time (`near`) or of every stored day (`whole`). */
export type OneTraceTarget = OneTraceRead | `${OneTraceRead}:${"near" | "whole"}`;

export interface OneTraceSeed {
  traces?: FakeOneTrace[];
  fail?: OneTraceTarget[];
  delay_ms?: Partial<Record<OneTraceTarget, number>>;
}

let seed: OneTraceSeed = {};
let reads: { read: OneTraceRead; path: string; query: Record<string, string> }[] = [];

/** Replaces every seeded trace, failure and delay, and forgets the reads; `{}` is a project without traces. */
export function seedTrace(next: OneTraceSeed): void {
  seed = next;
  reads = [];
}
/** The reads answered (or failed) since the last seed, oldest first, without `project`. */
export const oneTraceReads = () => reads;

type Answer = { status: 200; body: unknown } | { status: 404 | 422 | 503; code: string };
const NOT_FOUND: Answer = { status: 404, code: "not_found" };
const INVALID: Answer = { status: 422, code: "validation_failed" };

const DAY_MS = 86_400_000;
const MAX_SPANS = 10_000;
const MAX_LOGS = 2_000;
const MAX_MATCHES = 1_000;
const MESSAGE_CHARS = 300;

const spanOf = ({ dep_kind: _dep, ...s }: FakeTraceSpan): TraceSpan => ({
  parent_span_id: "", name: "", kind: "internal", service_name: "", start: "2026-12-27T14:58:13Z", duration_ms: 0, status: "ok", status_code: 0, status_message: "", attributes: {}, events: [], links: [], ...s,
});
const logOf = (traceId: string, { exception: _exception, attributes: _attributes, payload: _payload, code: _code, release: _release, ...l }: FakeTraceLog): LogRow => ({
  timestamp: "2026-12-27T14:58:13Z", app_id: "", environment: "production", level: "INFO", severity_number: 9, message: "", message_template: "", logger_name: _exception ? "apilens.exception" : "", origin: "",
  endpoint_method: "", endpoint_path: "", status_code: 0, consumer_id: "", consumer_name: "", trace_id: traceId, span_id: "", request_span_id: "", ...l,
});
const byTime = <T,>(at: (x: T) => string, id: (x: T) => string) => (a: T, b: T) => Date.parse(at(a)) - Date.parse(at(b)) || id(a).localeCompare(id(b));
const sum = <T,>(list: readonly T[], of: (x: T) => number) => list.reduce((n, x) => n + of(x), 0);

/** The rows of a trace within a day of `at`, or all of them. */
function rowsOf(t: FakeOneTrace, at: number | null) {
  const inside = (iso: string) => at === null || (Date.parse(iso) >= at - DAY_MS && Date.parse(iso) < at + DAY_MS);
  const deps = new Map((t.spans ?? []).map((s) => [s.span_id, s.dep_kind ?? ""] as const));
  return {
    deps,
    spans: (t.spans ?? []).map(spanOf).filter((s) => inside(s.start)).sort(byTime((s) => s.start, (s) => s.span_id)),
    logs: (t.logs ?? []).map((l) => logOf(t.trace_id, l)).filter((l) => inside(l.timestamp)).sort(byTime((l) => l.timestamp, (l) => l.id)),
    requests: (t.requests ?? [])
      .map((r): TraceRequest => ({ span_id: "", method: "", path: "", status_code: 200, timestamp: "2026-12-27T14:58:13Z", response_time_ms: 0, consumer_id: "", environment: "production", sampled: true, deps: null, ...r }))
      .filter((r) => inside(r.timestamp))
      .slice(0, 20),
  };
}
type Rows = ReturnType<typeof rowsOf>;

const raised = (s: TraceSpan, logs: readonly LogRow[]) => (s.events ?? []).some((e) => e.name === "exception") || logs.some((l) => l.logger_name === "apilens.exception" && l.span_id === s.span_id);

function summaryOf(t: FakeOneTrace, { deps, spans, logs, requests }: Rows, range_limited: boolean): TraceSummary {
  const root = spans.find((s) => !s.parent_span_id);
  const calls = (kind: string) => spans.filter((s) => deps.get(s.span_id) === kind);
  const first = spans[0]?.start ?? requests[0]?.timestamp ?? logs[0]?.timestamp ?? "";
  const end = spans.reduce((latest, s) => Math.max(latest, Date.parse(s.start) + Math.min(s.duration_ms, DAY_MS)), 0);
  const request = requests[0];
  return {
    trace_id: t.trace_id,
    start: first,
    duration_ms: root ? root.duration_ms : spans.length ? end - Date.parse(first) : (request?.response_time_ms ?? 0),
    status: spans.some((s) => s.status === "error") || (!spans.length && requests.some((r) => r.status_code >= 500)) ? "error" : "ok",
    spans: spans.length,
    errors: spans.filter((s) => s.status === "error").length,
    logs: logs.length,
    has_root: root !== undefined,
    root_name: root?.name ?? "",
    root_status_code: root?.status_code ?? 0,
    environment: "production",
    services: [...new Set(spans.map((s) => s.service_name).filter(Boolean))].sort(),
    db_calls: calls("db").length,
    db_ms: sum(calls("db"), (s) => s.duration_ms),
    http_calls: calls("http").length,
    http_ms: sum(calls("http"), (s) => s.duration_ms),
    requests,
    attribution: {
      kind: request ? "request" : "unattributed", reason: "", job_name: "", method: request?.method ?? "", path: request?.path ?? "", consumer_id: request?.consumer_id ?? "",
      detail_sampled_out: !spans.length && requests.length > 0 && requests.every((r) => r.sampled === false), ...t.attribution,
    },
    performance_issues: (t.findings ?? []).slice(0, 50),
    range_limited,
  };
}

const lightSpan = (s: TraceSpan, { deps, logs }: Rows): LightSpan => ({
  span_id: s.span_id, parent_span_id: s.parent_span_id, name: s.name, kind: s.kind, service_name: s.service_name, start: s.start, duration_ms: s.duration_ms, status: s.status, status_code: s.status_code,
  dep_kind: deps.get(s.span_id) ?? "", has_exception: raised(s, logs),
});
const lightLog = (l: LogRow): LightLog => ({
  id: l.id, span_id: l.span_id, timestamp: l.timestamp, level: l.level, message: l.message.slice(0, MESSAGE_CHARS), message_truncated: l.message.length > MESSAGE_CHARS, exception: l.logger_name === "apilens.exception",
});

/** Whether a span matches: its name, an attribute, or its exception's type or message. */
function matches(s: TraceSpan, t: FakeOneTrace, q: string): boolean {
  const has = (v: string | undefined) => (v ?? "").toLowerCase().includes(q.toLowerCase());
  return (
    has(s.name) ||
    Object.entries(s.attributes ?? {}).some(([k, v]) => k !== "exception.stacktrace" && (has(k) || has(v))) ||
    (s.events ?? []).some((e) => e.name === "exception" && has([e.attributes?.["exception.type"], e.attributes?.["exception.message"]].filter(Boolean).join(": "))) ||
    (t.logs ?? []).some((l) => l.exception && l.span_id === s.span_id && (has(l.message) || has(l.attributes?.["exception.type"])))
  );
}

/** What one read finds in rows; null when nothing is stored there. */
function answerOf(read: OneTraceRead, t: FakeOneTrace, rows: Rows, limited: boolean, spanId: string, q: string): unknown {
  switch (read) {
    case "summary":
      return rows.spans.length || rows.logs.length || rows.requests.length ? summaryOf(t, rows, limited) : null;
    case "spans":
      if (!rows.spans.length && !rows.logs.length) return null;
      return {
        trace_id: t.trace_id, spans: rows.spans.slice(0, MAX_SPANS).map((s) => lightSpan(s, rows)), logs: rows.logs.slice(0, MAX_LOGS).map(lightLog),
        spans_truncated: rows.spans.length > MAX_SPANS, logs_truncated: rows.logs.length > MAX_LOGS, range_limited: limited,
      };
    case "span": {
      const span = rows.spans.find((s) => s.span_id === spanId);
      return span ? { trace_id: t.trace_id, span } : null;
    }
    default: {
      if (!rows.spans.length) return null;
      const found = rows.spans.filter((s) => matches(s, t, q));
      return { trace_id: t.trace_id, span_ids: found.slice(0, MAX_MATCHES).map((s) => s.span_id), total: found.length, range_limited: limited };
    }
  }
}

export async function traceAnswer(path: string, p: URLSearchParams): Promise<Answer> {
  const { traces = [], fail = [], delay_ms: delays = {} } = seed;
  const [, , , area, id, part, spanId = ""] = path.split("/").map(decodeURIComponent);
  const read: OneTraceRead = area === "logs" ? "log" : part === "spans" && spanId ? "span" : (part as "summary" | "spans" | "search");
  const start = p.get("start") ?? "";
  const targets: OneTraceTarget[] = [read, `${read}:${start ? "near" : "whole"}`];
  reads.push({ read, path, query: Object.fromEntries([...p].filter(([k]) => k !== "project")) });
  // Taken before the wait, so a test can change what the next read does while this one waits.
  const wait = targets.map((t) => delays[t]).find((ms) => ms !== undefined) ?? 0;
  if (wait) await new Promise((done) => setTimeout(done, wait));
  if (targets.some((t) => fail.includes(t))) return { status: 503, code: "unavailable" };

  if (read === "log") {
    for (const t of traces) {
      const log = t.logs?.find((l) => l.id === id);
      if (!log) continue;
      const { attributes = {}, payload = "", code = null, release = "" } = log;
      return { status: 200, body: { log: logOf(t.trace_id, log), attributes, numbers: {}, payload, release, code, request: null } satisfies LogDetail };
    }
    return NOT_FOUND;
  }

  if (spanId && !/^[0-9a-f]{16}$/.test(spanId)) return INVALID;
  const q = (p.get("q") ?? "").trim();
  if (read === "search" && (q.length < 2 || q.length > 256)) return INVALID;
  const at = start ? Date.parse(start) : null;
  if (at !== null && (Number.isNaN(at) || start.length > 40 || at < Date.UTC(2000, 0, 1) || at > Date.now() + DAY_MS)) return INVALID;
  const trace = traces.find((t) => t.trace_id === id);
  if (!trace) return NOT_FOUND;
  // Nothing near the start time: every stored day is read once more, and the answer is whole.
  const near = at === null ? null : answerOf(read, trace, rowsOf(trace, at), read !== "span", spanId, q);
  const body = near ?? answerOf(read, trace, rowsOf(trace, null), false, spanId, q);
  return body === null ? NOT_FOUND : { status: 200, body };
}

// The trace of the frames (Figma 641:597), for both spec files of the trace page ------------------

export const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
export const TRACE_START = "2026-12-27T14:58:13Z";
/** An instant `ms` after the trace began. */
export const after = (ms: number): string => new Date(Date.parse(TRACE_START) + ms).toISOString();
/** The `n`th span id. */
export const sid = (n: number): string => n.toString(16).padStart(16, "0");

export const SPAN = { root: sid(1), auth: sid(2), load: sid(3), reserve: sid(4), holdsCall: sid(5), holds: sid(6), insertHold: sid(7), create: sid(8), stripe: sid(9), update: sid(10), idempotency: sid(11), insert: sid(12), publish: sid(13), respond: sid(14) };
export const STACK = [
  "Traceback (most recent call last):",
  '  File "/app/api/charges.py", line 58, in create',
  "    stripe.charge_card(card, amount)",
  '  File "/app/stripe_client.py", line 142, in charge_card',
  "    raise CardDeclinedError(body.code)",
  '  File "/usr/lib/python3.12/site-packages/httpx/_client.py", line 9, in send',
  "    return self._send(request)",
  "CardDeclinedError: card_declined",
].join("\n");

/** A failed charge: 38 spans of two services, an N+1 query, and an exception on the outbound call. */
export function chargeTrace(): FakeOneTrace & Required<Pick<FakeOneTrace, "spans" | "logs" | "requests" | "findings">> {
  const span = (span_id: string, parent_span_id: string, name: string, at: number, duration_ms: number, extra: Partial<FakeTraceSpan> = {}): FakeTraceSpan => ({ span_id, parent_span_id, name, start: after(at), duration_ms, service_name: "payments-api", ...extra });
  const db = { kind: "db", dep_kind: "db" } as const;
  const S = SPAN;
  return {
    trace_id: TRACE_ID,
    spans: [
      span(S.root, "", "POST /v1/charges", 0, 2410, { kind: "server", status: "error", status_code: 500 }),
      span(S.auth, S.root, "auth.verify_token", 4, 34),
      span(S.load, S.root, "customer.load_methods", 42, 480),
      ...Array.from({ length: 24 }, (_, i) => span(sid(100 + i), S.load, "SELECT payment_methods", 46 + i * 19, 18.8, db)),
      span(S.reserve, S.root, "ledger.reserve_funds", 526, 680),
      span(S.holdsCall, S.reserve, "POST ledger.internal/v1/holds", 538, 655, { kind: "client", dep_kind: "http" }),
      span(S.holds, S.holdsCall, "POST /v1/holds", 547, 640, { kind: "server", service_name: "ledger", status_code: 201 }),
      span(S.insertHold, S.holds, "INSERT INTO holds", 558, 210, { ...db, service_name: "ledger" }),
      span(S.create, S.root, "charges.create", 1228, 1040, { status: "error" }),
      span(S.stripe, S.create, "POST api.stripe.com/v1/charges", 1247, 240, {
        kind: "client", dep_kind: "http", status: "error", status_code: 402,
        attributes: { "http.request.method": "POST", "server.address": "api.stripe.com", "url.path": "/v1/charges", "http.response.status_code": "402", "error.type": "CardDeclinedError" },
        events: [{ time: after(1486), name: "exception", attributes: { "exception.type": "CardDeclinedError", "exception.message": "card_declined", "exception.stacktrace": STACK } }],
      }),
      span(S.update, S.create, "UPDATE holds SET status", 1499, 510, db),
      span(S.idempotency, S.create, "SET idempotency", 2012, 12, { kind: "client", dep_kind: "cache" }),
      span(S.insert, S.create, "INSERT INTO charges", 2027, 120, db),
      span(S.publish, S.create, "publish charges.settle", 2158, 28, { kind: "producer", dep_kind: "queue" }),
      span(S.respond, S.root, "respond", 2372, 28),
    ],
    logs: [
      { id: "bG9nLWV4Yw", span_id: S.stripe, timestamp: after(1486), level: "ERROR", message: "CardDeclinedError: card_declined", exception: true, attributes: { "exception.type": "CardDeclinedError", "exception.message": "card_declined" }, payload: STACK },
      { id: "bG9nLWluZm8", span_id: S.insert, timestamp: after(2150), level: "INFO", message: "charge ch_3Qx saved as declined", attributes: { charge: "ch_3Qx" }, payload: '{"charge":"ch_3Qx"}', code: { file: "/app/api/charges.py", line: 71, function: "create" } },
    ],
    requests: [{ id: "cmVxLTE", span_id: S.root, method: "POST", path: "/v1/charges", status_code: 500, timestamp: TRACE_START, response_time_ms: 2410, consumer_id: "acme-mobile" }],
    findings: [{ detector: "n_plus_one_query", issue_id: "", span_id: sid(100), parent_span_id: S.load, calls: 24, total_ms: 452, subject: "SELECT payment_methods" }],
  };
}
