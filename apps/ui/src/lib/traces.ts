// The Traces page: which stored traces it lists, as a URL. Pure helpers (URL state, API parameters,
// filter and chart rules, labels), unit-tested in traces.test.ts, and the browser's one read of a
// route handler. No React and no server imports.
//
// Traces are stored for a sample of requests, so nothing here is a count of the traffic.
import { parseAttrs } from "./span-attrs";
import { stampText } from "./explore";
import { type Cond, type ExploreRange, routeSearch } from "./explore-query";
import { csvField } from "./explore-detail";
import { type SummaryPart, errorShare } from "./explore-timeline";
import type { DependencyKind, EndpointTraffic, QueryRange, RequestTimeline, SpanSearchRow, TraceFilterParams, TraceHistogramBucket, TraceKind, TraceRow, TraceTimeline } from "./identity";
import { projectHref, traceHref } from "./routes";
import { ENV_ALL, envParam } from "./scope-defaults";
import { TRAFFIC_RANGES, parseAppParam } from "./traffic";

export type TraceOutcome = "error" | "ok";
export type TraceSort = "latest" | "slowest";
/** The kinds API Lens SDKs send, then the ones only OpenTelemetry sends. The API matches exactly. */
export type SpanKind = "server" | "internal" | "db" | "http" | "client" | "producer" | "consumer";

/** The page's state, all of it in the URL. "" means no filter. */
export interface TracesQuery {
  range: QueryRange;
  /** RFC 3339, both ends or neither; the window replaces the range. */
  from: string;
  to: string;
  /** "" is all environments, `all` in the URL. */
  env: string;
  /** An app id. */
  app: string;
  /** Upper case; with `path`, one endpoint. */
  method: string;
  path: string;
  consumer: string;
  outcome: TraceOutcome | "";
  /** 0 is no lower end. */
  minMs: number;
  /** Exclusive; 0 is no upper end. */
  maxMs: number;
  kind: TraceKind | "";
  dep: DependencyKind | "";
  spanKind: SpanKind | "";
  sort: TraceSort;
  /** Part of a span's name; "" is the trace list. */
  q: string;
  /** What the rows are: traces (the Traces page) or stored spans (the Spans page, its path). */
  rows: TraceRows;
  /** Only spans this service recorded (Spans view); traces with such a span (Traces view). */
  service: string;
  /** Only spans whose name holds this text (Spans view); traces with such a span (Traces view). */
  spanName: string;
  /** Span attribute conditions, `key:op:value` (lib/span-attrs.ts): spans meeting them all, or traces with such a span. */
  attrs: string[];
}

/** What the explorer lists: one row per trace, or one per stored span. */
export type TraceRows = "traces" | "spans";

export type TraceFilterField = "endpoint" | "outcome" | "duration" | "kind" | "consumer" | "dep" | "spanKind" | "service" | "spanName";

/** One filter chip. */
export interface TraceChip {
  field: TraceFilterField;
  label: string;
  op: "=" | "≥" | "<" | "contains" | "";
  value: string;
  paused: boolean;
}

export interface EndpointOption {
  method: string;
  path: string;
}

/** Long windows are slow here, so the range does not follow the project's first data as Traffic's does. */
export const DEFAULT_RANGE: QueryRange = "24h";
export const PAGE_SIZE = 50;
/** The most traces a span search lists (the API's limit). */
export const SEARCH_LIMIT = 100;
/** The longest span name the API searches for. */
export const MAX_SEARCH = 256;

const DAY_MS = 86_400_000;
/** The longest window the API reads. */
const MAX_WINDOW_MS = 7 * DAY_MS;
const MAX_ENV = 64;
const MAX_PATH = 1024;
const MAX_CONSUMER = 256;
const METHOD_RE = /^[A-Za-z]{1,16}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const MS_RE = /^\d{1,9}(\.\d{1,3})?$/;

/** A fixed choice of a filter, as its menu lists it. */
export interface Choice<T extends string = string> {
  value: T;
  label: string;
  detail?: string;
}

const OUTCOMES: readonly Choice<TraceOutcome>[] = [
  { value: "error", label: "Failed", detail: "At least one failed span" },
  { value: "ok", label: "Succeeded", detail: "No failed span" },
];
const KINDS: readonly Choice<TraceKind>[] = [
  { value: "request", label: "Request" },
  { value: "job", label: "Job" },
  { value: "unattributed", label: "Not attributed" },
];
const DEPENDENCIES: readonly Choice<DependencyKind>[] = [
  { value: "db", label: "Database" },
  { value: "http", label: "HTTP" },
  { value: "cache", label: "Cache" },
  { value: "queue", label: "Queue" },
  { value: "other", label: "Other" },
];
const SPAN_KINDS: readonly Choice<SpanKind>[] = [
  { value: "server", label: "Server" },
  { value: "internal", label: "Internal" },
  { value: "db", label: "Database" },
  { value: "http", label: "HTTP" },
  { value: "client", label: "Client" },
  { value: "producer", label: "Producer" },
  { value: "consumer", label: "Consumer" },
];
const SLOWER_THAN_MS = [100, 500, 1000, 5000, 10_000] as const;
const SORTS: readonly TraceSort[] = ["latest", "slowest"];

/** The filters of the Add filter menu, in its order (Figma 645:2239). */
export const TRACE_FIELDS: readonly { field: TraceFilterField; label: string }[] = [
  { field: "endpoint", label: "Endpoint" },
  { field: "outcome", label: "Outcome" },
  { field: "duration", label: "Duration" },
  { field: "kind", label: "Type" },
  { field: "consumer", label: "Consumer" },
  { field: "dep", label: "Dependency" },
  { field: "spanKind", label: "Span kind" },
  { field: "service", label: "Service" },
  { field: "spanName", label: "Span name" },
];

/** The filters each view takes: a trace has a type and a consumer; a span has a service and a name. */
const VIEW_FIELDS: Record<TraceRows, readonly TraceFilterField[]> = {
  // A trace view's span fields keep the traces that have such a span.
  traces: ["endpoint", "outcome", "duration", "kind", "consumer", "dep", "spanKind", "service", "spanName"],
  spans: ["endpoint", "outcome", "duration", "dep", "spanKind", "service", "spanName"],
};
/** The filter fields of a view, in the menu's order. */
export const viewFields = (rows: TraceRows) => TRACE_FIELDS.filter((f) => VIEW_FIELDS[rows].includes(f.field));
/** Fields whose value is typed, not picked from a list. */
export const TEXT_FIELDS: readonly TraceFilterField[] = ["service", "spanName"];
export const fieldLabel = (field: TraceFilterField): string => TRACE_FIELDS.find((f) => f.field === field)?.label ?? field;

// URL state ---------------------------------------------------------------------------------------

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => ((Array.isArray(v) ? v[0] : v) ?? "").trim();
const oneOf = <T extends string>(v: string, choices: readonly Choice<T>[]): T | "" => choices.find((c) => c.value === v)?.value ?? "";
const upTo = (v: string, max: number) => (v.length <= max ? v : "");
/** An instant the API takes, else NaN. `Date.parse` alone reads 30 February as 2 March. */
const instant = (v: string) => {
  const t = ISO_RE.test(v) ? Date.parse(v) : Number.NaN;
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v.slice(0, 10) ? t : Number.NaN;
};
const msParam = (v: string) => (MS_RE.test(v) ? Number(v) : 0);

/**
 * Reads the page's state from search params. An unknown or invalid value is ignored. A URL without
 * `env` reads `defaultEnv`; `env=all` is every environment.
 */
export function parseTracesQuery(params: SearchParams, defaultEnv: string, rows: TraceRows = "traces"): TracesQuery {
  const range = first(params.range) as QueryRange;
  const env = upTo(first(params.env), MAX_ENV);
  const method = first(params.method);
  const path = upTo(first(params.path), MAX_PATH);
  // A route is stored as its framework names it, which may be without a leading slash.
  const endpoint = METHOD_RE.test(method) && path !== "";
  const from = first(params.from);
  const to = first(params.to);
  const span = instant(to) - instant(from);
  const windowed = span > 0 && span <= MAX_WINDOW_MS;
  const minMs = msParam(first(params.min));
  const maxMs = msParam(first(params.max));
  const sort = first(params.sort) as TraceSort;
  return {
    range: TRAFFIC_RANGES.includes(range) ? range : DEFAULT_RANGE,
    from: windowed ? from : "",
    to: windowed ? to : "",
    env: env === "" ? defaultEnv : env === ENV_ALL ? "" : env,
    app: parseAppParam(params.app),
    method: endpoint ? method.toUpperCase() : "",
    path: endpoint ? path : "",
    consumer: upTo(first(params.consumer), MAX_CONSUMER),
    outcome: oneOf(first(params.status), OUTCOMES),
    minMs,
    maxMs: maxMs > minMs ? maxMs : 0,
    kind: oneOf(first(params.kind), KINDS),
    dep: oneOf(first(params.dep), DEPENDENCIES),
    spanKind: oneOf(first(params.span_kind), SPAN_KINDS),
    sort: SORTS.includes(sort) ? sort : "latest",
    q: upTo(first(params.q), MAX_SEARCH),
    rows,
    service: upTo(first(params.service), MAX_SEARCH),
    spanName: upTo(first(params.name), MAX_SEARCH),
    attrs: parseAttrs(params.attr),
  };
}

/**
 * The search string of `q`, defaults left out. The environment always goes in: a URL without one
 * reads the project's default, which may not be what `q` shows.
 */
export function tracesSearch(q: TracesQuery): string {
  const p = new URLSearchParams();
  const set = (key: string, v: string | number) => v && p.set(key, String(v));
  if (q.range !== DEFAULT_RANGE) p.set("range", q.range);
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  p.set("env", envParam(q.env));
  set("app", q.app);
  set("method", q.method);
  set("path", q.path);
  set("consumer", q.consumer);
  set("status", q.outcome);
  set("min", q.minMs);
  set("max", q.maxMs);
  set("kind", q.kind);
  set("dep", q.dep);
  set("span_kind", q.spanKind);
  if (q.sort !== "latest") p.set("sort", q.sort);
  set("q", q.q);
  set("service", q.service);
  set("name", q.spanName);
  for (const a of q.attrs ?? []) p.append("attr", a);
  return `?${p}`;
}

/** The filter params the URL names. */
const FILTER_PARAMS = ["range", "from", "to", "app", "method", "path", "consumer", "status", "min", "max", "kind", "dep", "span_kind", "sort", "service", "name"] as const;

/**
 * The filters of a link that `q` left out because they could not be read, as `key=value`: a
 * method without a path, an outcome that does not exist. Defaults left out on purpose are not.
 */
export function droppedParams(raw: URLSearchParams, q: TracesQuery): string[] {
  const kept = new URLSearchParams(tracesSearch(q));
  const defaults: Record<string, string> = { range: DEFAULT_RANGE, sort: "latest" };
  return FILTER_PARAMS.flatMap((key) => {
    const v = (raw.get(key) ?? "").trim();
    return v && !kept.has(key) && defaults[key] !== v ? [`${key}=${v}`] : [];
  });
}

/** The page's URL for `q`. */
export function tracesHref(project: string, q: TracesQuery): string {
  return `${projectHref(project, q.rows === "spans" ? "spans" : "traces")}${tracesSearch(q)}`;
}

/** A route handler of the page (`part` as in `traces/<part>`) for the same state, `cursor` for a next page. */
export function tracesApi(project: string, q: TracesQuery, part: "" | "timeline" | "shapes" | "spans" | "endpoints" = "", cursor = ""): string {
  const more = cursor ? `&${new URLSearchParams({ cursor })}` : "";
  return `/api/projects/${encodeURIComponent(project)}/traces${part ? `/${part}` : ""}${tracesSearch(q)}${more}`;
}

/** The consumers of the page's time, environment and app: Explore's facet handler (its counts are of requests, not traces). */
export function consumersApi(project: string, q: TracesQuery, search: string): string {
  const conds: Cond[] = [
    ...(q.env ? [{ field: "env", op: "eq", value: q.env } as Cond] : []),
    ...(q.app ? [{ field: "app", op: "eq", value: q.app } as Cond] : []),
  ];
  const scope = { range: q.range as ExploreRange, from: q.from || undefined, to: q.to || undefined, conds };
  return `/api/projects/${encodeURIComponent(project)}/requests/facets${routeSearch(scope, { field: "consumer", ...(search ? { search } : {}) })}`;
}

/**
 * One read of a route handler from the browser: its answer, null when it failed, or undefined when
 * there is nothing left to show it in: `signal` cancelled it, or the session is over and the
 * browser is on its way to sign in.
 */
export async function askRoute<A extends { ok: true }>(url: string, signal: AbortSignal): Promise<A | null | undefined> {
  try {
    const res = await fetch(url, { signal, cache: "no-store", headers: { accept: "application/json" } });
    const body = (await res.json().catch(() => null)) as A | { ok: false; code?: string; next?: string } | null;
    if (signal.aborted) return undefined;
    if (body?.ok) return body;
    if (res.status === 401 && body?.code === "session_expired") {
      window.location.assign(body.next ?? "/sign-in");
      return undefined;
    }
    return null;
  } catch {
    return signal.aborted ? undefined : null;
  }
}

// API parameters ------------------------------------------------------------------------------------

type ScopeParams = Pick<TraceFilterParams, "range" | "from" | "to" | "env" | "app">;

/** The time, environment and app, which every read takes. */
export function scopeParams(q: TracesQuery): ScopeParams {
  return {
    ...(q.from && q.to ? { from: q.from, to: q.to } : { range: q.range }),
    ...(q.env ? { env: q.env } : {}),
    ...(q.app ? { app: q.app } : {}),
  };
}

/** The filters that both the trace list and the span search take. */
function spanParams(q: TracesQuery): Pick<TraceFilterParams, "status" | "dep_kind" | "span_kind" | "span_name" | "span_service" | "attr"> {
  return {
    ...(q.outcome ? { status: q.outcome } : {}),
    ...(q.dep ? { dep_kind: q.dep } : {}),
    ...(q.spanKind ? { span_kind: q.spanKind } : {}),
    // One stored span must meet these together with span_kind and dep_kind.
    ...(q.spanName ? { span_name: q.spanName } : {}),
    ...(q.service ? { span_service: q.service } : {}),
    ...(q.attrs?.length ? { attr: q.attrs } : {}),
  };
}

/** `GET /traces/histogram`: without the duration, which the API ignores there. */
export function histogramParams(q: TracesQuery): TraceFilterParams {
  return {
    ...scopeParams(q),
    ...spanParams(q),
    ...(q.method && q.path ? { method: q.method, path: q.path } : {}),
    ...(q.consumer ? { consumer: q.consumer } : {}),
    ...(q.kind ? { kind: q.kind } : {}),
  };
}

/** `GET /traces`: one page of the list. */
export function listParams(q: TracesQuery): TraceFilterParams & { sort: TraceSort; limit: number } {
  return {
    ...histogramParams(q),
    ...(q.minMs ? { min_duration_ms: q.minMs } : {}),
    ...(q.maxMs ? { max_duration_ms: q.maxMs } : {}),
    sort: q.sort,
    limit: PAGE_SIZE,
  };
}

/**
 * `GET /traces/timeline`: every filter of the list but its status, so the chart's legend keeps the
 * other status's count when one is picked (as Explore's levels do).
 */
export function timelineParams(q: TracesQuery): TraceFilterParams {
  const { sort: _sort, limit: _limit, status: _status, ...rest } = listParams(q);
  return rest;
}

/** The trace timeline in the request timeline's shape, so Explore's StatusChart draws it: OK as success, failed as error. */
export function asRequestTimeline(t: TraceTimeline): RequestTimeline {
  return {
    from: t.from,
    to: t.to,
    bucket_seconds: t.bucket_seconds,
    buckets: (t.buckets ?? []).map((b) => ({ ts: b.ts, requests: b.traces, successful: b.ok, client_errors: 0, server_errors: b.failed })),
  };
}

/** The chart's totals line, as Explore's: `222,730 traces · 1.6% failed · 100 ms p95`. */
export function timelineSummary(t: TraceTimeline): SummaryPart[] {
  const parts: SummaryPart[] = [{ n: t.total.toLocaleString("en-US"), word: t.total === 1 ? "trace" : "traces" }];
  if (t.total > 0) {
    parts.push({ n: errorShare(t.failed / t.total), word: "failed" });
    parts.push({ n: t.p95_ms < 1 ? "<1 ms" : durationLabel(t.p95_ms >= 1000 ? Math.round(t.p95_ms / 10) * 10 : Math.round(t.p95_ms)), word: "p95" });
  }
  return parts;
}

/** `GET /traces/spans`: only what a span search can narrow by. */
export function searchParams(q: TracesQuery) {
  return { ...scopeParams(q), ...spanParams(q), name: q.q, sort: "slowest" as const, limit: SEARCH_LIMIT };
}

/**
 * Each endpoint once, busiest first: the API answers one row per app, and routes an app declared
 * without any traffic too, which have no traces to filter, so they are left out.
 */
export function endpointOptions(endpoints: readonly EndpointTraffic[]): EndpointOption[] {
  const by = new Map<string, EndpointOption & { requests: number }>();
  for (const e of endpoints) {
    if (!e.path || e.discovered_only) continue;
    const method = e.method.toUpperCase();
    const key = `${method} ${e.path}`;
    const seen = by.get(key);
    if (seen) seen.requests += e.requests;
    else by.set(key, { method, path: e.path, requests: e.requests });
  }
  return [...by.values()].sort((a, b) => b.requests - a.requests).map(({ method, path }) => ({ method, path }));
}

// Filters -------------------------------------------------------------------------------------------

const PAUSED: readonly TraceFilterField[] = ["endpoint", "consumer", "kind", "duration"];

/** The filters a span search cannot use; they apply again once the search is cleared. */
export function pausedFilters(q: Pick<TracesQuery, "q">): readonly TraceFilterField[] {
  return q.q ? PAUSED : [];
}

/** The choices of a filter whose values are fixed; null for the ones read from the project. */
export function fixedChoices(field: TraceFilterField): readonly Choice[] | null {
  switch (field) {
    case "outcome":
      return OUTCOMES;
    case "duration":
      return SLOWER_THAN_MS.map((ms) => ({ value: String(ms), label: `At least ${durationLabel(ms)}` }));
    case "kind":
      return KINDS;
    case "dep":
      return DEPENDENCIES;
    case "spanKind":
      return SPAN_KINDS;
    default:
      return null;
  }
}

/** What a filter is set to, as its menu's values name it; "" when it is not set. */
export function filterValue(q: TracesQuery, field: TraceFilterField): string {
  switch (field) {
    case "endpoint":
      return q.path ? `${q.method} ${q.path}` : "";
    case "duration":
      return q.minMs && !q.maxMs ? String(q.minMs) : "";
    default:
      return q[field];
  }
}

/** `q` with `field` set to one of its menu's values, replacing the earlier one; "" removes it. */
export function withFilter(q: TracesQuery, field: TraceFilterField, value: string): TracesQuery {
  switch (field) {
    case "endpoint": {
      const at = value.indexOf(" ");
      return { ...q, method: value.slice(0, Math.max(0, at)), path: value.slice(at + 1) };
    }
    case "duration":
      return { ...q, minMs: Number(value), maxMs: 0 };
    default:
      return { ...q, [field]: value };
  }
}

/** Whether a filter chip or an app is set. The time and the environment are not filters here. */
export function hasFilters(q: TracesQuery): boolean {
  return q.app !== "" || traceChips(q).length > 0 || (q.attrs?.length ?? 0) > 0;
}

/** `q` without its filter chips and app; the time, environment, order and search stay. */
export function clearFilters(q: TracesQuery): TracesQuery {
  return TRACE_FIELDS.reduce<TracesQuery>((out, { field }) => withFilter(out, field, ""), { ...q, app: "", attrs: [] });
}

/** The active filters as chips, in the menu's order. */
export function traceChips(q: TracesQuery): TraceChip[] {
  const paused = pausedFilters(q);
  // A view shows its own fields only; the others stay in the URL for the other view.
  return viewFields(q.rows ?? "traces").flatMap(({ field, label }): TraceChip[] => {
    const chip = { field, label, paused: paused.includes(field) };
    if (field === "duration") {
      if (!q.minMs && !q.maxMs) return [];
      if (q.minMs && q.maxMs) return [{ ...chip, op: "=", value: durationSpan(q.minMs, q.maxMs) }];
      return [q.minMs ? { ...chip, op: "≥", value: durationLabel(q.minMs) } : { ...chip, op: "<", value: durationLabel(q.maxMs) }];
    }
    const value = filterValue(q, field);
    if (!value) return [];
    return [{ ...chip, op: field === "spanName" ? "contains" : "=", value: fixedChoices(field)?.find((c) => c.value === value)?.label ?? value }];
  });
}

// Durations and the chart ---------------------------------------------------------------------------

/** A duration as chips and the chart name it: `500 ms`, `1 s`, `1.5 s`, `1 min`. */
export function durationLabel(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  return ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`;
}
const durationSpan = (min: number, max: number) => `${durationLabel(min)} to ${durationLabel(max)}`;

const count = (n: number) => n.toLocaleString("en-US");
const traces = (n: number, word = "trace") => `${count(n)} ${word}${n === 1 ? "" : "s"}`;

type Bucket = Pick<TraceHistogramBucket, "min_ms" | "max_ms">;

/** What stands under a bar: `<1 ms`, `500 ms`, `≥1 min`. */
export function bucketLabel(b: Bucket): string {
  if (b.max_ms === null) return `≥${durationLabel(b.min_ms)}`;
  return b.min_ms === 0 ? `<${durationLabel(b.max_ms)}` : durationLabel(b.min_ms);
}

/** A bar's name for assistive tech: `500 ms to 1 s, 148 traces`. */
export function bucketName(b: TraceHistogramBucket): string {
  return `${bucketRange(b)}, ${traces(b.traces)}`;
}

/** A bar's range in words, as its tooltip heads it: `500 ms to 1 s`, `Shorter than 1 ms`, `1 min or longer`. */
export function bucketRange(b: Bucket): string {
  return b.max_ms === null ? `${durationLabel(b.min_ms)} or longer` : b.min_ms === 0 ? `Shorter than ${durationLabel(b.max_ms)}` : durationSpan(b.min_ms, b.max_ms);
}

/** For each bucket, whether the duration filter overlaps it; all false without one. */
export function selectedBuckets(q: Pick<TracesQuery, "minMs" | "maxMs">, buckets: readonly Bucket[]): boolean[] {
  if (!q.minMs && !q.maxMs) return buckets.map(() => false);
  return buckets.map((b) => q.minMs < (b.max_ms ?? Number.POSITIVE_INFINITY) && (q.maxMs || Number.POSITIVE_INFINITY) > b.min_ms);
}

/** `q` after bar `i` is picked: exactly that bucket, or no duration when it was the only one selected. */
export function pickBucket(q: TracesQuery, buckets: readonly Bucket[], i: number): TracesQuery {
  const on = selectedBuckets(q, buckets);
  if (on[i] && on.filter(Boolean).length === 1) return { ...q, minMs: 0, maxMs: 0 };
  return { ...q, minMs: buckets[i].min_ms, maxMs: buckets[i].max_ms ?? 0 };
}

/** The chart's caption. `matching` is the list's total, null until it is known; `total` is the chart's, which ignores the duration. */
export function durationCaption(q: Pick<TracesQuery, "minMs" | "maxMs">, matching: number | null, total: number): string {
  if (matching === null || (!q.minMs && !q.maxMs)) return traces(total, "stored trace");
  const are = matching === 1 ? "is" : "are";
  const what =
    q.minMs && q.maxMs ? `took ${durationSpan(q.minMs, q.maxMs)}`
    : q.minMs ? `${are} ${durationLabel(q.minMs)} or longer`
    : `${are} shorter than ${durationLabel(q.maxMs)}`;
  return `${count(matching)} of ${traces(total, "stored trace")} ${what}`;
}

// Rows ----------------------------------------------------------------------------------------------

/** What a trace is called: its endpoint, its job, its root span's name. */
export function rowTitle(r: Pick<TraceRow, "kind" | "method" | "path" | "job_name" | "root_name">): string {
  if (r.kind === "job" && r.job_name) return r.job_name;
  if (r.path) return `${r.method} ${r.path}`.trim();
  return r.root_name || "Unnamed trace";
}

/** The status badge: the HTTP code when there is one, else "Error" when a span failed, else none. */
export function rowStatus(r: Pick<TraceRow, "root_status_code" | "errors">): { text: string; tone: "error" | "warn" | "neutral" | "none" } {
  const code = r.root_status_code;
  if (code > 0) return { text: String(code), tone: code >= 500 ? "error" : code >= 400 ? "warn" : "neutral" };
  // Not a request: no code to show, so only a failure is named, as in the Failed column.
  return r.errors > 0 ? { text: "Error", tone: "error" } : { text: "–", tone: "none" };
}

/**
 * The trace's page. The start time makes its reads fast, but they look one day around it, so a
 * trace of a day or more goes without one rather than being answered in part.
 */
export function rowHref(project: string, r: Pick<TraceRow, "trace_id" | "start" | "duration_ms">): string {
  return traceHref(project, r.trace_id, r.duration_ms < DAY_MS ? { start: r.start } : {});
}

/**
 * The trace's page at the matching span. The row does not say how long the trace is, so the time
 * finds the span but does not promise that the reads around it are the whole trace.
 */
export function spanRowHref(project: string, r: Pick<SpanSearchRow, "trace_id" | "span_id" | "first">): string {
  return traceHref(project, r.trace_id, { start: r.first, span: r.span_id });
}

/** What a matching span called: `postgresql / payments`; "" when it is not a dependency call. */
export const spanDependency = (r: Pick<SpanSearchRow, "dep_system" | "dep_target">): string => [r.dep_system, r.dep_target].filter(Boolean).join(" / ");

/** When a trace started, in `tz`: `27 Dec 14:58:13`. The list reaches back 7 days, so the year is left out. */
export function traceStamp(iso: string, tz: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "–";
  const [day, month, , clock] = stampText(at, tz).split(" ");
  return `${day} ${month} ${clock}`;
}

/** The list's footer: `Showing 50 of 344 stored traces`. */
export const listFooter = (shown: number, total: number): string => `Showing ${count(shown)} of ${traces(Math.max(shown, total), "stored trace")}`;

/** The search's footer; `more` when other traces match than the ones listed. */
export function searchFooter(shown: number, more: boolean): string {
  if (more) return `Showing ${traces(shown)} with a matching stored span. More match, so narrow the search or the time range.`;
  return `${traces(shown)} with a matching stored span`;
}

// Export ------------------------------------------------------------------------------------------

/** The fields a trace export writes, in order. */
export const TRACE_EXPORT_COLUMNS = ["trace_id", "start", "duration_ms", "kind", "method", "path", "root_name", "root_status_code", "spans", "errors", "services", "consumer_id", "environment", "db_calls", "db_ms", "http_calls", "http_ms"] as const;
type ExportColumn = (typeof TRACE_EXPORT_COLUMNS)[number];
const exportValue = (r: TraceRow, c: ExportColumn) => (c === "services" ? (r.services ?? []).join(" ") : (r[c] ?? ""));

/** Traces as CSV, one row each, services space-separated. */
export function tracesCsv(rows: readonly TraceRow[]): string {
  const lines = [TRACE_EXPORT_COLUMNS.join(",")];
  for (const r of rows) lines.push(TRACE_EXPORT_COLUMNS.map((c) => csvField(exportValue(r, c))).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** Traces as pretty JSON, only the exported fields. */
export function tracesJson(rows: readonly TraceRow[]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(TRACE_EXPORT_COLUMNS.map((c) => [c, c === "services" ? (r.services ?? []) : (r[c] ?? null)]))),
    null,
    2,
  );
}
