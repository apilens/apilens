// The Traces view (ADR 0012): the project's stored traces (Traces), what its requests call
// (Dependencies: databases, other services, caches, queues) and one trace's page. Pure helpers
// (URL state, copy), unit-tested in traces.test.ts.
import { parseConsumersQuery } from "./consumers";
import type { DependencyKind, DependencyRow, QueryRange, TraceRequest, TraceRow } from "./identity";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";

export type TracesTab = "traces" | "dependencies";
export type TraceStatus = "" | "ok" | "error";
export type TraceSort = "latest" | "slowest";

/**
 * The page's state, all of it in the URL: `?range=&from=&to=&env=&app=` (read as the Consumers
 * page reads them), `tab`, the list's filters (`method`, `path`, `consumer`, `status`, `min`,
 * `sort`), and on Dependencies the `kind` shown and the dependency whose calls are open (`dep`).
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
  sort: TraceSort;
  kind: "" | DependencyKind;
  /** The open dependency (depKey), or "". */
  dep: string;
}

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export const DEPENDENCY_KINDS: readonly DependencyKind[] = ["db", "http", "cache", "queue", "other"];
export const KIND_LABEL: Record<DependencyKind, string> = { db: "Database", http: "Outbound HTTP", cache: "Cache", queue: "Queue", other: "Other" };
/** The Duration facet's steps, in ms. */
export const MIN_DURATIONS: readonly number[] = [100, 500, 1000, 5000];
/** The furthest offset `GET /traces` pages to. */
export const MAX_TRACE_OFFSET = 10_000;
/** Calls per request from which a dependency reads as a likely N+1. */
export const N_PLUS_ONE = 10;

export function parseTracesQuery(params: SearchParams): TracesQuery {
  const { range, from, to, env, app, method, path } = parseConsumersQuery(params);
  const status = first(params.status);
  const kind = first(params.kind);
  const min = Number(first(params.min));
  const consumer = (first(params.consumer) ?? "").trim();
  const dep = first(params.dep) ?? "";
  return {
    range,
    from,
    to,
    env,
    app,
    tab: first(params.tab) === "dependencies" ? "dependencies" : "traces",
    method,
    path,
    consumer: consumer.length <= 256 ? consumer : "",
    status: status === "ok" || status === "error" ? status : "",
    min: Number.isFinite(min) && min > 0 && min <= 3_600_000 ? Math.floor(min) : 0,
    sort: first(params.sort) === "slowest" ? "slowest" : "latest",
    kind: (DEPENDENCY_KINDS as readonly string[]).includes(kind ?? "") ? (kind as DependencyKind) : "",
    dep: dep.length <= 512 && parseDepKey(dep) ? dep : "",
  };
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
  } else {
    if (q.consumer) p.set("consumer", q.consumer);
    if (q.status) p.set("status", q.status);
    if (q.min) p.set("min", String(q.min));
    if (q.sort === "slowest") p.set("sort", "slowest");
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

/** The Traces tab's own filters as `GET /traces` takes them. */
export function listParams(q: TracesQuery): { consumer?: string; status?: "ok" | "error"; min_duration_ms?: number; sort: TraceSort } {
  return { ...(q.consumer ? { consumer: q.consumer } : {}), ...(q.status ? { status: q.status } : {}), ...(q.min ? { min_duration_ms: q.min } : {}), sort: q.sort };
}

/** The removable filters the URL carries that the sidebar does not show. */
export function filterChips(project: string, q: TracesQuery): { key: string; label: string; href: string }[] {
  const out: { key: string; label: string; href: string }[] = [];
  if (q.method || q.path) out.push({ key: "endpoint", label: `${q.method} ${q.path}`.trim(), href: tracesHref(project, { ...q, method: "", path: "", dep: "" }) });
  if (q.tab === "traces" && q.consumer) out.push({ key: "consumer", label: `Consumer ${q.consumer}`, href: tracesHref(project, { ...q, consumer: "" }) });
  return out;
}

/** What a trace is called in the list: its endpoint, else its root span, else its id. */
export function traceName(t: Pick<TraceRow, "method" | "path" | "root_name" | "trace_id">): string {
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
