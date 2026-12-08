// The Traces view (ADR 0012): the project's stored traces (Traces), what its requests call
// (Dependencies: databases, other services, caches, queues), where the stored spans' time goes by
// span name (Spans, ADR 0018) and one trace's page. Pure helpers
// (URL state, copy), unit-tested in traces.test.ts.
import { parseConsumersQuery } from "./consumers";
import type {
  DependencyKind,
  EndpointTraffic,
  DependencyRow,
  QueryRange,
  RequestDeps,
  SpanStatRow,
  SpanStatsSort,
  TraceAttribution,
  TraceFilterParams,
  TraceHistogram,
  TraceKind,
  TraceReason,
  TraceRequest,
  TraceRow,
} from "./identity";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";

export type TracesTab = "traces" | "dependencies" | "spans";
export type TraceStatus = "" | "ok" | "error";
export type TraceSort = "latest" | "slowest";

/**
 * The page's state, all of it in the URL: `?range=&from=&to=&env=&app=` (read as the Consumers
 * page reads them), `tab`, the list's filters (`method`, `path`, `consumer`, `status`, `min`,
 * `max`, `sort`, what a trace must contain: `span_kind`, `dep_kind`, `dep_system`, `dep_target`,
 * `ai`, and what the trace is: `type`), the span search (`span`), on Dependencies the `kind` shown and the dependency whose
 * calls are open (`dep`), and on Spans the span kind (`span_kind`), the name search (`q`) and the order (`sort`).
 */
export interface TracesQuery {
  range: QueryRange;
  from: string;
  to: string;
  env: string;
  app: string;
  tab: TracesTab;
  method: string;
  path: string;
  consumer: string;
  status: TraceStatus;
  /** Only traces at least this long, in ms; 0 means any. */
  min: number;
  /** Only traces shorter than this, in ms; 0 means no upper bound. With `min`, one histogram bucket. */
  max: number;
  sort: TraceSort;
  /** Only traces with a stored span of this kind, as the SDK named it; "" means any. */
  spanKind: string;
  /** Only traces with a stored call to a dependency of this kind, system and target ("" means any). One span must match all that are set. */
  depKind: "" | DependencyKind;
  depSystem: string;
  depTarget: string;
  /** Only traces with at least one LLM call. */
  ai: boolean;
  /** Only request, job or unattributed traces (`?type=`); "" means any. */
  traceKind: "" | TraceKind;
  /** Span search: text a stored span's name must contain; "" shows the trace list. */
  span: string;
  kind: "" | DependencyKind;
  /** The open dependency (depKey), or "". */
  dep: string;
  /** Spans tab: text a span's name must contain (`?q=`); "" means any. Its kind filter is `spanKind`. */
  spanQuery: string;
  /** Spans tab: the order of the span names (`?sort=`), largest first. */
  spanSort: SpanStatsSort;
}

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export const TRACE_KINDS: readonly TraceKind[] = ["request", "job", "unattributed"];
export const TRACE_KIND_LABEL: Record<TraceKind, string> = { request: "Request", job: "Job", unattributed: "Unattributed" };
export const DEPENDENCY_KINDS: readonly DependencyKind[] = ["db", "http", "cache", "queue", "other"];
export const KIND_LABEL: Record<DependencyKind, string> = { db: "Database", http: "Outbound HTTP", cache: "Cache", queue: "Queue", other: "Other" };
/** The Duration facet's steps, in ms. */
export const MIN_DURATIONS: readonly number[] = [100, 500, 1000, 5000];
/** The orders of the Spans tab, the default first. */
export const SPAN_SORTS: readonly { sort: SpanStatsSort; label: string; meta: string }[] = [
  { sort: "estimated_total_ms", label: "Most total time first", meta: "most total time first" },
  { sort: "p95_ms", label: "Highest p95 first", meta: "highest p95 first" },
  { sort: "estimated_count", label: "Most runs first", meta: "most runs first" },
];
export const DEFAULT_SPAN_SORT: SpanStatsSort = "estimated_total_ms";
/** The most span names `GET /traces/span-stats` lists. */
export const SPAN_STATS_LIMIT = 100;
/** The furthest offset `GET /traces` pages to. */
export const MAX_TRACE_OFFSET = 10_000;
/** Calls per request from which a dependency reads as a likely N+1. */
export const N_PLUS_ONE = 10;

export function parseTracesQuery(params: SearchParams): TracesQuery {
  const { range, from, to, env, app, method, path } = parseConsumersQuery(params);
  const status = first(params.status);
  const kind = first(params.kind);
  const min = duration(first(params.min));
  const max = duration(first(params.max));
  const depKind = first(params.dep_kind);
  const consumer = (first(params.consumer) ?? "").trim();
  const dep = first(params.dep) ?? "";
  const tab = first(params.tab);
  const sort = first(params.sort);
  return {
    range,
    from,
    to,
    env,
    app,
    tab: tab === "dependencies" || tab === "spans" ? tab : "traces",
    method,
    path,
    consumer: consumer.length <= 256 ? consumer : "",
    status: status === "ok" || status === "error" ? status : "",
    min,
    max: max > min ? max : 0,
    sort: sort === "slowest" ? "slowest" : "latest",
    spanKind: text(first(params.span_kind), 32),
    depKind: (DEPENDENCY_KINDS as readonly string[]).includes(depKind ?? "") ? (depKind as DependencyKind) : "",
    depSystem: text(first(params.dep_system), 64),
    depTarget: text(first(params.dep_target), 255),
    ai: first(params.ai) === "1",
    traceKind: (TRACE_KINDS as readonly string[]).includes(first(params.type) ?? "") ? (first(params.type) as TraceKind) : "",
    span: text(first(params.span), 256),
    kind: (DEPENDENCY_KINDS as readonly string[]).includes(kind ?? "") ? (kind as DependencyKind) : "",
    dep: dep.length <= 512 && parseDepKey(dep) ? dep : "",
    spanQuery: text(first(params.q), 256),
    spanSort: SPAN_SORTS.some((s) => s.sort === sort) ? (sort as SpanStatsSort) : DEFAULT_SPAN_SORT,
  };
}

/** A duration of the URL, in whole ms: 0 for none or nonsense. */
function duration(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 3_600_000 ? Math.floor(n) : 0;
}

/** A text value of the URL, trimmed; "" when it is longer than the API takes. */
function text(v: string | undefined, max: number): string {
  const t = (v ?? "").trim();
  return t.length <= max ? t : "";
}

/** The page URL for `q`, leaving defaults out. Paging is never carried. */
export function tracesHref(project: string, q: Partial<TracesQuery>): string {
  const p = new URLSearchParams();
  if (q.range) p.set("range", q.range);
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  if (q.env !== undefined) p.set("env", envParam(q.env));
  if (q.app) p.set("app", q.app);
  if (q.method) p.set("method", q.method);
  if (q.path) p.set("path", q.path);
  if (q.tab === "dependencies") {
    p.set("tab", "dependencies");
    if (q.kind) p.set("kind", q.kind);
    if (q.dep) p.set("dep", q.dep);
  } else if (q.tab === "spans") {
    p.set("tab", "spans");
    if (q.spanKind) p.set("span_kind", q.spanKind);
    if (q.spanQuery) p.set("q", q.spanQuery);
    if (q.spanSort && q.spanSort !== DEFAULT_SPAN_SORT) p.set("sort", q.spanSort);
  } else {
    if (q.consumer) p.set("consumer", q.consumer);
    if (q.status) p.set("status", q.status);
    if (q.min) p.set("min", String(q.min));
    if (q.max) p.set("max", String(q.max));
    if (q.sort === "slowest") p.set("sort", "slowest");
    if (q.spanKind) p.set("span_kind", q.spanKind);
    if (q.depKind) p.set("dep_kind", q.depKind);
    if (q.depSystem) p.set("dep_system", q.depSystem);
    if (q.depTarget) p.set("dep_target", q.depTarget);
    if (q.ai) p.set("ai", "1");
    if (q.traceKind) p.set("type", q.traceKind);
    if (q.span) p.set("span", q.span);
  }
  const s = p.toString();
  return `${projectHref(project, "traces")}${s ? `?${s}` : ""}`;
}

/** One trace's page. */
export function traceHref(project: string, traceId: string): string {
  return projectHref(project, "traces", encodeURIComponent(traceId));
}

/** A trace id as the API takes it: 32 lowercase hex characters (W3C). */
export const isTraceId = (s: string) => /^[0-9a-f]{32}$/.test(s);

/** The page's scope as the query API takes it. */
export function scopeParams(q: TracesQuery): { range: QueryRange; env?: string; app?: string; from?: string; to?: string; method?: string; path?: string } {
  return {
    range: q.range,
    ...(q.env ? { env: q.env } : {}),
    ...(q.app ? { app: q.app } : {}),
    ...(q.from && q.to ? { from: q.from, to: q.to } : {}),
    ...(q.method ? { method: q.method } : {}),
    ...(q.path ? { path: q.path } : {}),
  };
}

/** What a span must be for a trace to contain it, as `GET /traces` and `GET /traces/spans` take it. */
export function containsParams(q: TracesQuery): Pick<TraceFilterParams, "span_kind" | "dep_kind" | "dep_system" | "dep_target"> {
  return {
    ...(q.spanKind ? { span_kind: q.spanKind } : {}),
    ...(q.depKind ? { dep_kind: q.depKind } : {}),
    ...(q.depSystem ? { dep_system: q.depSystem } : {}),
    ...(q.depTarget ? { dep_target: q.depTarget } : {}),
  };
}

/** The Traces tab's own filters as `GET /traces` and its histogram take them (the histogram leaves the duration bounds out itself). */
export function filterParams(q: TracesQuery): Pick<TraceFilterParams, "consumer" | "status" | "min_duration_ms" | "max_duration_ms" | "span_kind" | "dep_kind" | "dep_system" | "dep_target" | "has_ai" | "kind"> {
  return {
    ...(q.consumer ? { consumer: q.consumer } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.min ? { min_duration_ms: q.min } : {}),
    ...(q.max ? { max_duration_ms: q.max } : {}),
    ...containsParams(q),
    ...(q.ai ? { has_ai: true } : {}),
    ...(q.traceKind ? { kind: q.traceKind } : {}),
  };
}

/** The list's filters and its order. */
export function listParams(q: TracesQuery): ReturnType<typeof filterParams> & { sort: TraceSort } {
  return { ...filterParams(q), sort: q.sort };
}

/** Whether the trace list is narrowed by anything but the page's scope (time, environment, app). */
export function hasListFilter(q: TracesQuery): boolean {
  return Boolean(q.status || q.min || q.max || q.consumer || q.method || q.path || q.spanKind || q.depKind || q.depSystem || q.depTarget || q.ai || q.traceKind);
}

/** A dependency a trace must contain, in words: `Database postgresql shop`. */
function containsText(q: Pick<TracesQuery, "depKind" | "depSystem" | "depTarget">): string {
  const system = q.depKind === "http" && q.depSystem === "http" ? "" : q.depSystem;
  return [q.depKind ? KIND_LABEL[q.depKind] : "", system, q.depTarget].filter(Boolean).join(" ");
}

/** The removable filters the URL carries that the sidebar does not show. */
export function filterChips(project: string, q: TracesQuery, latency: (ms: number) => string = (ms) => `${ms} ms`): { key: string; label: string; href: string }[] {
  const out: { key: string; label: string; href: string }[] = [];
  if (q.method || q.path) out.push({ key: "endpoint", label: `${q.method} ${q.path}`.trim(), href: tracesHref(project, { ...q, method: "", path: "", dep: "" }) });
  if (q.tab !== "traces") return out;
  if (q.consumer) out.push({ key: "consumer", label: `Consumer ${q.consumer}`, href: tracesHref(project, { ...q, consumer: "" }) });
  if (q.span) out.push({ key: "span", label: `Span name contains ${q.span}`, href: tracesHref(project, { ...q, span: "" }) });
  if (q.spanKind) out.push({ key: "span_kind", label: `Has a ${q.spanKind} span`, href: tracesHref(project, { ...q, spanKind: "" }) });
  // The kind alone is a sidebar value; a system or a target is only here.
  if (q.depSystem || q.depTarget) out.push({ key: "contains", label: `Calls ${containsText(q)}`, href: tracesHref(project, { ...q, depSystem: "", depTarget: "" }) });
  if (q.max) out.push({ key: "duration", label: `Duration ${latency(q.min)} to ${latency(q.max)}`, href: tracesHref(project, { ...q, min: 0, max: 0 }) });
  return out;
}

/** How many endpoints the sidebar lists: the busiest of the page's scope. */
export const ENDPOINT_FILTER_LIMIT = 200;

/**
 * The sidebar's Endpoint rows: the scope's endpoints by method and route template (one row for a
 * path several apps serve, its requests summed), the picked one first, then the busiest. The endpoint in the URL is always
 * a row, so it can be cleared when it is not among the busiest. Picking one keeps the tab and
 * closes an open dependency.
 */
export function endpointRows(project: string, q: TracesQuery, endpoints: readonly Pick<EndpointTraffic, "method" | "path" | "requests">[] | null | undefined): { value: string; label: string; count: number; on: boolean; href: string; only: string }[] {
  const sum = new Map<string, { method: string; path: string; count: number }>();
  for (const ep of endpoints ?? []) {
    const method = ep.method.toUpperCase();
    const key = `${method} ${ep.path}`;
    const row = sum.get(key);
    if (row) row.count += ep.requests;
    else sum.set(key, { method, path: ep.path, count: ep.requests });
  }
  const selected = `${q.method.toUpperCase()} ${q.path}`;
  if (q.method && q.path && !sum.has(selected)) sum.set(selected, { method: q.method.toUpperCase(), path: q.path, count: 0 });
  return [...sum.entries()]
    // The picked endpoint leads, so it is in view however long the list is.
    .sort(([ka, a], [kb, b]) => Number(kb === selected) - Number(ka === selected) || b.count - a.count)
    .map(([key, ep]) => {
      const on = key === selected;
      const only = tracesHref(project, { ...q, method: ep.method, path: ep.path, dep: "" });
      return { value: key, label: key, count: ep.count, on, href: on ? tracesHref(project, { ...q, method: "", path: "", dep: "" }) : only, only };
    });
}

/** The traces of one endpoint, in a scope another page holds (Traffic's endpoints table). */
export function endpointTracesHref(project: string, ep: Pick<EndpointTraffic, "method" | "path">, scope: { range?: QueryRange; from?: string; to?: string; env?: string; app?: string }): string {
  return tracesHref(project, { range: scope.range, from: scope.from, to: scope.to, env: scope.env, app: scope.app, method: ep.method.toUpperCase(), path: ep.path });
}

/** One bar of the duration histogram. */
export interface HistogramBar {
  min: number;
  /** 0 for the open-ended last bucket, as `TracesQuery.max` has it. */
  max: number;
  traces: number;
  /** Its height against the tallest bar, 0 to 1. */
  share: number;
  /** Whether the URL's duration bounds are this bucket. */
  on: boolean;
  label: string;
}

/**
 * The histogram's bars: the buckets from the first to the last that hold a trace (or are the
 * selected one), so a project whose traces all take 20 to 200 ms is not drawn as a sliver among
 * empty buckets. Empty when no stored trace matched: the page then draws no chart, not a row of zeros.
 */
export function histogramBars(h: Pick<TraceHistogram, "buckets" | "total"> | null, q: Pick<TracesQuery, "min" | "max">, latency: (ms: number) => string): HistogramBar[] {
  if (!h || !h.total) return [];
  const on = (b: { min_ms: number; max_ms: number | null }) => (b.max_ms === null ? q.max === 0 && q.min > 0 && q.min === b.min_ms : q.max === b.max_ms && q.min === b.min_ms);
  const keep = h.buckets.map((b) => b.traces > 0 || on(b));
  const from = keep.indexOf(true);
  const to = keep.lastIndexOf(true);
  if (from < 0) return [];
  const top = Math.max(...h.buckets.map((b) => b.traces));
  return h.buckets.slice(from, to + 1).map((b) => ({
    min: b.min_ms,
    max: b.max_ms ?? 0,
    traces: b.traces,
    share: top > 0 ? b.traces / top : 0,
    on: on(b),
    label: b.max_ms === null ? `${latency(b.min_ms)} or more` : `${latency(b.min_ms)} to ${latency(b.max_ms)}`,
  }));
}

/** The span search form's hidden fields: the page's URL state but the search text itself. */
export function searchFields(project: string, q: TracesQuery): [string, string][] {
  const href = tracesHref(project, { ...q, span: "" });
  const i = href.indexOf("?");
  return i < 0 ? [] : [...new URLSearchParams(href.slice(i + 1)).entries()];
}

/** The Spans tab's filters and order as `GET /traces/span-stats` takes them, over the page's scope. */
export function spanStatsParams(q: TracesQuery): ReturnType<typeof scopeParams> & { kind?: string; q?: string; sort: SpanStatsSort; limit: number } {
  return { ...scopeParams(q), ...(q.spanKind ? { kind: q.spanKind } : {}), ...(q.spanQuery ? { q: q.spanQuery } : {}), sort: q.spanSort, limit: SPAN_STATS_LIMIT };
}

/** Whether the Spans tab is narrowed by anything but the page's scope (time, environment, app). */
export function hasSpanFilter(q: TracesQuery): boolean {
  return Boolean(q.spanKind || q.spanQuery || q.method || q.path);
}

/** The Spans tab's name search form's hidden fields: the page's URL state but the search text itself. */
export function spanQueryFields(project: string, q: TracesQuery): [string, string][] {
  const href = tracesHref(project, { ...q, tab: "spans", spanQuery: "" });
  const i = href.indexOf("?");
  return i < 0 ? [] : [...new URLSearchParams(href.slice(i + 1)).entries()];
}

/**
 * The span search for one row of the Spans tab: the Traces tab finding traces by that span name
 * and kind. Null when the name is empty or longer than the search takes: there is then nothing to open.
 */
export function spanTracesHref(project: string, q: TracesQuery, s: Pick<SpanStatRow, "name" | "kind">): string | null {
  const name = s.name.trim();
  if (!name || name.length > 256) return null;
  return tracesHref(project, { ...q, tab: "traces", dep: "", span: name, spanKind: s.kind.length <= 32 ? s.kind : "", sort: "slowest" });
}

/** The span kinds the Spans sidebar offers: those of the listed rows and the one in use, in name order. */
export function spanKinds(rows: readonly Pick<SpanStatRow, "kind">[] | null | undefined, selected: string): string[] {
  const kinds = new Set((rows ?? []).map((r) => r.kind).filter(Boolean));
  if (selected) kinds.add(selected);
  return [...kinds].sort((a, b) => a.localeCompare(b));
}

/** The note of the Spans tab. */
export const SPAN_STATS_NOTE = "These are estimates from stored spans. Exact request numbers are on the Requests and Dependencies views.";

/** The note of a span search. */
export const SPAN_SEARCH_NOTE =
  "Only stored spans are searched. Spans are kept for sampled, failed and slow requests, so a trace that is not found here may still have happened.";

/** The note of the duration histogram. */
export const HISTOGRAM_NOTE = "Stored traces only, so this is the shape of what you can open, not the latency of all traffic.";

/** What a trace is called in the list: its job, else its endpoint, else its root span, else its id. */
export function traceName(t: Pick<TraceRow, "method" | "path" | "root_name" | "trace_id" | "job_name">): string {
  if (t.job_name) return t.job_name;
  if (t.path) return `${t.method} ${t.path}`.trim();
  return t.root_name || t.trace_id;
}

/** Where a trace's time went, from its stored spans: `12 queries 340 ms · 2 calls 1.20 s`, or "". */
export function traceBreakdown(t: Pick<TraceRow, "db_calls" | "db_ms" | "http_calls" | "http_ms">, latency: (ms: number) => string): string {
  const parts: string[] = [];
  if (t.db_calls) parts.push(`${t.db_calls} ${t.db_calls === 1 ? "query" : "queries"} ${latency(t.db_ms)}`);
  if (t.http_calls) parts.push(`${t.http_calls} ${t.http_calls === 1 ? "call" : "calls"} ${latency(t.http_ms)}`);
  return parts.join(" · ");
}

/** A dependency's identity in the URL: its four names, each percent-encoded, joined by `|`. */
export function depKey(d: Pick<DependencyRow, "kind" | "system" | "target" | "operation">): string {
  return [d.kind, d.system, d.target, d.operation].map(encodeURIComponent).join("|");
}

export function parseDepKey(key: string): Pick<DependencyRow, "kind" | "system" | "target" | "operation"> | null {
  const parts = key.split("|");
  if (parts.length !== 4) return null;
  try {
    const [kind, system, target, operation] = parts.map(decodeURIComponent);
    if (!(DEPENDENCY_KINDS as readonly string[]).includes(kind)) return null;
    return { kind: kind as DependencyKind, system, target, operation };
  } catch {
    return null;
  }
}

/** A dependency in words: `SELECT postgresql orders`, `GET api.stripe.com`. */
export function depName(d: Pick<DependencyRow, "kind" | "system" | "target" | "operation">): string {
  const system = d.kind === "http" ? "" : d.system;
  return [d.operation, system, d.target].filter(Boolean).join(" ") || KIND_LABEL[d.kind];
}

/** Whether a dependency is called often enough per request to look like an N+1. */
export const isNPlusOne = (d: Pick<DependencyRow, "calls_per_request">) => d.calls_per_request >= N_PLUS_ONE;

/** A share (0 to 1) as a percentage: `<1%`, `12%`; `–` when unknown. */
export function shareText(share: number | null): string {
  if (share === null || !Number.isFinite(share)) return "–";
  const pct = share * 100;
  if (pct > 0 && pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

/** Calls per request: one decimal under 10, whole above. */
export function perRequestText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n < 10 ? n.toFixed(1).replace(/\.0$/, "") : String(Math.round(n));
}

/**
 * The request a trace page leads with: the one whose span no other request of the trace is under,
 * which is the earliest (requests come oldest first).
 */
export function leadRequest(requests: readonly TraceRequest[] | null | undefined): TraceRequest | null {
  return requests?.[0] ?? null;
}

/** The sampling note of the Traces tab. */
export const SAMPLED_NOTE =
  "Traces are kept for sampled, failed and slow requests, so this list is not every request. The numbers under Dependencies are counted on every request and are exact.";

/** Why a trace has no request, in words. Only what the stored data says: "" when it says nothing. */
export const TRACE_REASON_TEXT: Record<TraceReason, string> = {
  "": "",
  background_job: "Started by a background job, not by an API request.",
  no_request_found: "No request found: its spans arrived without a request and none of the project's requests matched them.",
  not_attributed_yet: "Not attributed yet: its spans arrived without a request and are waiting to be matched to one.",
};

/** The badge a trace carries in the list: none for a request trace, and none when an older server does not say. */
export function traceBadge(t: Pick<TraceRow, "kind" | "reason">): { label: string; title: string } | null {
  if (t.kind === "job") return { label: "Job", title: TRACE_REASON_TEXT.background_job };
  if (t.kind !== "unattributed") return null;
  const title = TRACE_REASON_TEXT[t.reason ?? ""] || "Its stored spans name no request and no job.";
  return { label: t.reason === "not_attributed_yet" ? "Not attributed yet" : "Unattributed", title };
}

/** What a trace page says the trace is: a label, the job or endpoint, and a sentence when there is a reason. Null from an older server. */
export function attributionText(a: TraceAttribution | null | undefined): { label: string; name: string; note: string } | null {
  if (!a) return null;
  const sampledOut = a.detail_sampled_out ? "The request was recorded, but the SDK sampled its detail out, so no spans were kept." : "";
  if (a.kind === "job") return { label: "Job trace", name: a.job_name, note: TRACE_REASON_TEXT.background_job };
  if (a.kind === "request") return { label: "Request trace", name: `${a.method} ${a.path}`.trim(), note: sampledOut };
  return { label: "Unattributed trace", name: "", note: TRACE_REASON_TEXT[a.reason] || "Its stored data names no request and no job." };
}

/** The label an estimated dependency summary always carries. */
export const ESTIMATED_DEPS_LABEL = "Estimated from stored spans, a lower bound";

/** The notes under a request's dependency summary: none for an exact one. */
export function depsNotes(d: Pick<RequestDeps, "estimated" | "truncated" | "spans">): string[] {
  if (!d.estimated) return [];
  const notes = [
    `${ESTIMATED_DEPS_LABEL}. This request's SDK sent no dependency summary, so it was built from ${d.spans} stored ${d.spans === 1 ? "span" : "spans"}. Spans are sampled and capped, so calls may be missing. It is not counted under Dependencies.`,
  ];
  if (d.truncated) notes.push("The trace had more spans than the estimate reads, so calls are missing for that reason too.");
  return notes;
}

/** One service of a trace with more than one. */
export interface ServiceSummary {
  service: string;
  spans: number;
  errors: number;
  /** Time in the service's own spans, not in the spans under them: each span's duration less the time its children cover. */
  selfMs: number;
  /** `selfMs` over the sum of every service's, 0 to 1; null when no span took time. */
  share: number | null;
  /** Position in the summary, which picks the colour. */
  index: number;
}

interface ServiceSpan {
  span_id: string;
  parent_span_id: string;
  service_name: string;
  start: string;
  duration_ms: number;
  status: string;
}

/** The name shown for spans that carry no service name. */
export const NO_SERVICE = "(no service)";

/**
 * The services of a trace, most own time first: spans, failed spans and own time each. Own time
 * is a span's duration less the union of its children's intervals (clipped to the span), so time
 * a service spends waiting on another is counted once, in the one that did the work. Empty when
 * the trace has fewer than two services: there is then nothing to tell apart.
 */
export function serviceSummary(spans: readonly ServiceSpan[] | null | undefined): ServiceSummary[] {
  if (!spans?.length) return [];
  const names = new Set(spans.map((s) => s.service_name));
  if (names.size < 2) return [];
  const children = new Map<string, [number, number][]>();
  const at = (s: ServiceSpan): [number, number] => {
    const from = Date.parse(s.start);
    return [from, from + Math.max(0, s.duration_ms)];
  };
  for (const s of spans) {
    if (!s.parent_span_id) continue;
    const list = children.get(s.parent_span_id) ?? [];
    list.push(at(s));
    children.set(s.parent_span_id, list);
  }
  const by = new Map<string, ServiceSummary>();
  for (const s of spans) {
    const [from, to] = at(s);
    let covered = 0;
    let end = from;
    for (const [a, b] of (children.get(s.span_id) ?? []).sort((x, y) => x[0] - y[0])) {
      const lo = Math.max(a, end);
      const hi = Math.min(b, to);
      if (hi > lo) {
        covered += hi - lo;
        end = hi;
      }
    }
    const self = Number.isFinite(from) ? Math.max(0, to - from - covered) : 0;
    const row = by.get(s.service_name) ?? { service: s.service_name || NO_SERVICE, spans: 0, errors: 0, selfMs: 0, share: null, index: 0 };
    row.spans += 1;
    if (s.status === "error") row.errors += 1;
    row.selfMs += self;
    by.set(s.service_name, row);
  }
  const out = [...by.values()].sort((a, b) => b.selfMs - a.selfMs || b.spans - a.spans || a.service.localeCompare(b.service));
  const total = out.reduce((n, r) => n + r.selfMs, 0);
  return out.map((r, index) => ({ ...r, index, share: total > 0 ? r.selfMs / total : null }));
}

/** The fill classes services cycle through, in summary order. */
export const SERVICE_FILLS: readonly string[] = ["tc-fill-app", "tc-fill-db", "tc-fill-ai", "tc-fill-other", "tc-fill-http"];

/** The fill class of each service of a multi-service trace, by the name its spans carry. */
export function serviceFills(summary: readonly ServiceSummary[]): Map<string, string> {
  return new Map(summary.map((s) => [s.service === NO_SERVICE ? "" : s.service, SERVICE_FILLS[s.index % SERVICE_FILLS.length]]));
}
