// The trace page's rules: its URL, the names, facts, notices and finding texts it shows, when a
// trace has to be read again in full, and the browser's read of a route handler. Unit-tested in
// trace.test.ts. No React and no server imports.
import { type Cond, exploreUrl } from "./explore-query";
import { windowAround } from "./explore-detail";
import type { LightTrace, RequestDeps, TracePerformanceFinding, TraceRequest, TraceSummary } from "./identity";
import { rowStatus, rowTitle, traceStamp } from "./traces";
import { formatLatency } from "./traffic";

// The URL and the route handlers ------------------------------------------------------------------

/** What a trace link carries besides the trace: about when it started, and the span to show. */
export interface TraceLinkState {
  /** "" when absent or invalid. */
  start: string;
  span: string;
}

const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const START = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_START = 40;
const EARLIEST_START = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;

/** A W3C trace id, as the API lists it. */
export const isTraceId = (v: string): boolean => TRACE_ID.test(v);
export const isSpanId = (v: string): boolean => SPAN_ID.test(v);

/** Whether the API takes `v` as a start time: a real RFC 3339 time from 2000 to a day from `now`. */
export function isTraceStart(v: string, now = Date.now()): boolean {
  const m = v.length <= MAX_START ? START.exec(v) : null;
  if (!m) return false;
  // `Date.parse` alone reads 30 February as 2 March.
  const local = Date.parse(`${m[1]}Z`);
  if (Number.isNaN(local) || new Date(local).toISOString().slice(0, 10) !== v.slice(0, 10)) return false;
  const at = Date.parse(v);
  return at >= EARLIEST_START && at <= now + DAY_MS;
}

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Reads a trace link. An invalid value is ignored. */
export function parseTraceLink(params: SearchParams, now = Date.now()): TraceLinkState {
  const start = first(params.start);
  const span = first(params.span);
  return { start: isTraceStart(start, now) ? start : "", span: isSpanId(span) ? span : "" };
}

/** A route handler of one trace: `part` as in `traces/<trace id>/<part>`; empty parameters are left out. */
export function traceApi(project: string, traceId: string, part: string, params: Record<string, string> = {}): string {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "")).toString();
  return `/api/projects/${encodeURIComponent(project)}/traces/${traceId}/${part}${query ? `?${query}` : ""}`;
}

/** What a read gave: its data, "missing" (404), null (failed), or undefined (cancelled, or on the way to sign-in). */
export type TraceAsk<T> = T | "missing" | null | undefined;

/** One read of a route handler from the browser, as `askRoute` of traces.ts, but telling "not stored" from "failed". */
export async function askTrace<A extends { ok: true }>(url: string, signal: AbortSignal): Promise<TraceAsk<A>> {
  try {
    // One that is cancelled at once, by the next in the same moment, is not sent.
    await null;
    if (signal.aborted) return undefined;
    const res = await fetch(url, { signal, cache: "no-store", headers: { accept: "application/json" } });
    const body = (await res.json().catch(() => null)) as A | { ok: false; code?: string; next?: string } | null;
    if (signal.aborted) return undefined;
    if (body?.ok) return body;
    // A handler's 401 names the page to go to. Without a session cookie the proxy answers, and does not.
    if (res.status === 401) {
      window.location.assign(body?.next ?? "/sign-in?reason=session_expired");
      return undefined;
    }
    return res.status === 404 ? "missing" : null;
  } catch {
    return signal.aborted ? undefined : null;
  }
}

/** The request in Explore: its panel open, and the log around the time it was made. */
export function requestHref(project: string, r: Pick<TraceRequest, "id" | "timestamp" | "environment">): string {
  const conds: Cond[] = r.environment ? [{ field: "env", op: "eq", value: r.environment }] : [];
  return exploreUrl(project, { id: r.id, conds, ...windowAround(r.timestamp, 5) });
}

// Names and facts ---------------------------------------------------------------------------------

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;

/** `4bf92f35…0e4736` */
export const shortTraceId = (id: string): string => `${id.slice(0, 8)}…${id.slice(-6)}`;

/** `240 ms`, `2.41 s`, `1 min 5 s`, `30 h 0 min` */
export function traceDuration(ms: number): string {
  if (!(ms >= 60_000)) return formatLatency(ms);
  const seconds = Math.round(ms / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  const minutes = Math.round(ms / 60_000);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** What the trace is called; "Trace" and its short id when nothing names it, or without a summary. */
export function traceTitle(traceId: string, s: Pick<TraceSummary, "attribution" | "root_name"> | null): string {
  const unnamed = `Trace ${shortTraceId(traceId)}`;
  if (!s) return unnamed;
  const { kind, method, path, job_name } = s.attribution;
  const named = path || s.root_name || (kind === "job" && job_name);
  return named ? rowTitle({ kind, method, path, job_name, root_name: s.root_name }) : unnamed;
}

/** The status beside the title; null when nothing stored says how the trace ended. */
export function traceBadge(s: Pick<TraceSummary, "spans" | "errors" | "has_root" | "root_status_code" | "requests">): ReturnType<typeof rowStatus> | null {
  const requested = s.requests[0]?.status_code ?? 0;
  if (s.spans > 0) return s.has_root ? rowStatus({ root_status_code: s.root_status_code || requested, errors: s.errors }) : null;
  return s.requests.length > 0 ? rowStatus({ root_status_code: requested, errors: 0 }) : null;
}

export interface TraceFact {
  label: "Duration" | "Spans" | "Failed spans" | "Database" | "HTTP" | "Services" | "Consumer" | "Environment" | "Started" | "Trace ID";
  value: string;
  /** The full value, when `value` may be cut. */
  title?: string;
  tone?: "error";
}

/** The facts' names, in order, for the header's loading state. */
export const FACT_LABELS: readonly TraceFact["label"][] = ["Duration", "Spans", "Failed spans", "Database", "HTTP", "Services", "Consumer", "Environment", "Started", "Trace ID"];

/** The most requests of a trace the API answers. */
const MAX_REQUESTS = 20;

const callsText = (calls: number, ms: number) => (calls > 0 ? `${traceDuration(ms)}, ${plural(calls, "call")}` : "–");

/** The calls of one kind the requests counted themselves, for a trace without spans. */
function countedCalls(requests: readonly Pick<TraceRequest, "deps">[], kind: "db" | "http"): string {
  const deps = requests.map((r) => r.deps).filter((d): d is RequestDeps => Boolean(d));
  if (deps.length < requests.length) return "Not known";
  const groups = deps.flatMap((d) => d.groups).filter((g) => g.kind === kind);
  const text = callsText(groups.reduce((n, g) => n + g.calls, 0), groups.reduce((n, g) => n + g.total_ms, 0));
  const least = deps.some((d) => d.estimated) || requests.length >= MAX_REQUESTS;
  return least && text !== "–" ? `≥ ${text}` : text;
}

/** The header's facts. One without a value is left out, and a total nobody counted is never 0. */
export function traceFacts(s: TraceSummary, tz: string): TraceFact[] {
  const spans = s.spans > 0;
  const known = spans || s.requests.length > 0;
  const facts: (TraceFact | false)[] = [
    known && { label: "Duration", value: `${spans && !s.has_root ? "≥ " : ""}${traceDuration(s.duration_ms)}` },
    spans && { label: "Spans", value: count(s.spans) },
    spans && { label: "Failed spans", value: count(s.errors), ...(s.errors > 0 ? { tone: "error" } : {}) },
    known && { label: "Database", value: spans ? callsText(s.db_calls, s.db_ms) : countedCalls(s.requests, "db") },
    known && { label: "HTTP", value: spans ? callsText(s.http_calls, s.http_ms) : countedCalls(s.requests, "http") },
    { label: "Services", value: s.services.join(", "), title: s.services.join(", ") },
    { label: "Consumer", value: s.attribution.consumer_id, title: s.attribution.consumer_id },
    { label: "Environment", value: s.environment, title: s.environment },
    { label: "Started", value: traceStamp(s.start, tz), title: s.start },
    { label: "Trace ID", value: shortTraceId(s.trace_id), title: s.trace_id },
  ];
  return facts.filter((f): f is TraceFact => f !== false && f.value !== "");
}

// What the page can show --------------------------------------------------------------------------

type Counts = Pick<TraceSummary, "spans" | "logs" | "range_limited">;
type Loaded = Pick<LightTrace, "spans" | "logs" | "spans_truncated" | "logs_truncated" | "range_limited">;

/**
 * Whether the light trace, read near the link's start time only, lacks rows. A summary of every
 * stored day tells: it counts more, or a list was cut and its rest may start earlier.
 */
export function needsWholeTrace(s: Counts | null, t: Loaded): boolean {
  if (!t.range_limited || !s || s.range_limited) return false;
  return s.spans > t.spans.length || s.logs > t.logs.length || t.spans_truncated || t.logs_truncated;
}

/** Whether nothing but the request is stored. A summary near the start time only cannot tell. */
export const onlyRequest = (s: TraceSummary): boolean => !s.range_limited && s.requests.length > 0 && s.spans === 0 && s.logs === 0;

/** Why there are no spans, for the box of a trace that is only a request. */
export function onlyRequestText(s: Pick<TraceSummary, "attribution" | "requests">): string {
  if (!s.attribution.detail_sampled_out) return "No spans were stored for this request.";
  const exact = s.requests.length < MAX_REQUESTS && s.requests.every((r) => r.deps && !r.deps.estimated);
  return `This request was sampled out.${exact ? " The totals above are still exact." : ""}`;
}

export type TraceNoticeKind = "limited" | "no-root" | "spans-cut" | "logs-cut" | "no-spans" | "sampled-out";

/** What is missing from the trace on screen. */
export function traceNotices(s: TraceSummary | null, t: Loaded): TraceNoticeKind[] {
  const out: TraceNoticeKind[] = [];
  const limited = s ? s.range_limited || needsWholeTrace(s, t) : t.range_limited;
  if (limited) out.push("limited");
  if (t.spans.length === 0) {
    // A summary of every day that counts spans knows better: they are only not here.
    if (!s || s.range_limited || s.spans === 0) out.push(s?.attribution.detail_sampled_out ? "sampled-out" : "no-spans");
  } else {
    // Near the start time only, or in a cut list, a missing root proves nothing.
    const rootless = s ? !s.range_limited && s.spans > 0 && !s.has_root : !t.range_limited && !t.spans_truncated && t.spans.every((x) => x.parent_span_id);
    if (rootless) out.push("no-root");
  }
  if (t.spans_truncated) out.push("spans-cut");
  if (t.logs_truncated) out.push("logs-cut");
  return out;
}

/** The notices as sentences, to be read one after the other. */
export function noticeTexts(kinds: readonly TraceNoticeKind[], s: TraceSummary | null, t: Loaded, start: string, tz: string): string[] {
  // A summary of the days near the start time has no real totals.
  const of = (shown: number, total: number | undefined, word: string) => `the first ${count(shown)}${total !== undefined && total > shown && !s?.range_limited ? ` of ${count(total)}` : ""} ${word}`;
  const cut = [kinds.includes("spans-cut") && of(t.spans.length, s?.spans, "spans"), kinds.includes("logs-cut") && of(t.logs.length, s?.logs, "logs")].filter(Boolean);
  const texts: Record<Exclude<TraceNoticeKind, "spans-cut" | "logs-cut">, string> = {
    limited: `Showing only what was stored within a day of ${traceStamp(start, tz)}. There may be more.`,
    "no-root": "Part of this trace is missing: the span that started it wasn’t stored. Times cover only the spans shown.",
    "no-spans": "No spans were stored for this trace. Its logs are listed below.",
    "sampled-out": "This request was sampled out, so only its logs are shown.",
  };
  return [
    ...kinds.flatMap((k) => (k === "spans-cut" || k === "logs-cut" ? [] : [texts[k]])),
    ...(cut.length ? [`This trace is too large to show in full. You’re seeing ${cut.join(" and ")}.`] : []),
  ];
}

// Findings ----------------------------------------------------------------------------------------

const MAX_SUBJECT = 120;

/** A finding as a sentence. `parent` is the name of the span its calls ran under, "" when it is not loaded. */
export function findingText(f: TracePerformanceFinding, parent: string): { text: string; title?: string } {
  const long = f.subject.length > MAX_SUBJECT;
  const subject = long ? `${f.subject.slice(0, MAX_SUBJECT)}…` : f.subject;
  const took = `took ${traceDuration(f.total_ms)}.`;
  const ran = `${subject} ran ${count(f.calls)} times${parent ? ` under ${parent}` : ""} and ${took}`;
  const text =
    f.detector === "n_plus_one_query" ? `N+1 query: ${ran}`
    : f.detector === "repeated_http_call" ? `Repeated call: ${ran}`
    : `Slow query: ${f.calls > 1 ? ran : `${subject} ${took}`}`;
  return { text, ...(long ? { title: f.subject } : {}) };
}

/** A finding's badge and the span it stands on: the parent of repeated calls when it is loaded, else its own span. */
export function findingBadge(f: TracePerformanceFinding, isLoaded: (spanId: string) => boolean): { span: string; text: string } {
  if (f.detector === "slow_query") return { span: f.span_id, text: "Slow query" };
  const span = f.parent_span_id && isLoaded(f.parent_span_id) ? f.parent_span_id : f.span_id;
  return { span, text: f.detector === "n_plus_one_query" ? `${count(f.calls)} spans, N+1` : `${count(f.calls)} repeated calls` };
}

// Search ------------------------------------------------------------------------------------------

/** The length of a search text the API takes, after trimming. */
export const MIN_FIND = 2;
export const MAX_FIND = 256;

/** The search's count: `1 of 2`, `1 of 1,000, 3,412 match`. `at` is the current match, from 1; `listed` are in the list. */
export function matchText(at: number, listed: number, total: number): string {
  if (total === 0) return "No spans match";
  if (listed === 0) return `${count(total)} match, past the spans shown`;
  return `${count(at)} of ${count(listed)}${total > listed ? `, ${count(total)} match` : ""}`;
}
