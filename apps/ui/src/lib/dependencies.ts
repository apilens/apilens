// The Dependencies page: what the project's requests call and wait for, as a URL. Pure helpers (URL
// state, route handler addresses, number and state labels), unit-tested in dependencies.test.ts. No
// React and no server imports.
//
// The numbers are counted by the SDK on every request. Example calls come from stored traces, which
// are a sample.
import { csvField } from "./explore-detail";
import { formatPercent, ratio } from "./format";
import type { Dependencies, DependencyKind, DependencyKindTotal, DependencyRow, DependencySpan, DependencyTime, DependencyTimeseries, QueryRange, RequestTimeline } from "./identity";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";
import { sameDay } from "./time-zone";
import { DEFAULT_RANGE, type TracesQuery, parseTracesQuery, spanRowHref, traceStamp } from "./traces";
import { formatLatency } from "./traffic";

/** One row of the table: what the API groups by. */
export type DependencyId = Pick<DependencyRow, "kind" | "system" | "target" | "operation">;
export type CallSort = "slowest" | "latest";
/** The drawer's tabs, in order; Overview is the default and stays out of the URL. */
export const DRAWER_TABS = [
  { tab: "overview", label: "Overview" },
  { tab: "endpoints", label: "Endpoints" },
  { tab: "apps", label: "Apps" },
  { tab: "calls", label: "Example calls" },
] as const;
export type DependencyTab = (typeof DRAWER_TABS)[number]["tab"];
const isTab = (v: string): v is DependencyTab => DRAWER_TABS.some((t) => t.tab === v);

/** The page's state, all of it in the URL. "" means no filter. */
export interface DependenciesQuery {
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
  /** The kind filter. */
  dep: DependencyKind | "";
  /** The dependency in the drawer. */
  open: DependencyId | null;
  /** The drawer's tab (URL `tab`). */
  tab: DependencyTab;
  sort: CallSort;
  /** Only failed calls. */
  failed: boolean;
  /** Only the table's rows with failed calls: the sidebar's Failed only, applied here to the rows read. */
  failedOnly: boolean;
  /** The filter bar's System, Target and Operation: exact values, applied here to the rows read. */
  system: string;
  target: string;
  operation: string;
  /** The column the table is ordered by, largest first; applied here to the rows read. */
  order: TableOrder;
}

/** The columns the table can be ordered by, largest first; `total` is the default and the API's own order. */
export const TABLE_ORDERS = ["total", "calls", "failed", "per_request", "average", "slowest", "p95", "share"] as const;
export type TableOrder = (typeof TABLE_ORDERS)[number];
const isOrder = (v: string): v is TableOrder => (TABLE_ORDERS as readonly string[]).includes(v);

/** One example call, as the drawer shows it. */
export interface ExampleCall {
  trace_id: string;
  span_id: string;
  title: string;
  /** RFC 3339. */
  start: string;
  duration_ms: number;
  failed: boolean;
  /** The calling endpoint; "" when not known. */
  method: string;
  path: string;
}

/** A kind's words: its chip and column, its calls, its group of small ones, and what a request called. */
interface KindWords {
  kind: DependencyKind;
  label: string;
  none: string;
  grouped: string;
  one: string;
}
export const KINDS: readonly KindWords[] = [
  { kind: "db", label: "Databases", none: "No database calls", grouped: "Other database calls", one: "a database" },
  { kind: "http", label: "HTTP", none: "No HTTP calls", grouped: "Other HTTP calls", one: "an HTTP service" },
  { kind: "cache", label: "Caches", none: "No cache calls", grouped: "Other cache calls", one: "a cache" },
  { kind: "queue", label: "Queues", none: "No queue calls", grouped: "Other queue calls", one: "a queue" },
  { kind: "other", label: "Other", none: "No other calls", grouped: "Other calls", one: "any other dependency" },
];
const words = (kind: string) => KINDS.find((k) => k.kind === kind);

/** The kinds the page names: "Other" only when it has calls or is the picked one. */
export function shownKinds(totals: readonly DependencyKindTotal[], picked: DependencyKind | ""): readonly KindWords[] {
  return KINDS.filter((k) => k.kind !== "other" || picked === "other" || totals.some((t) => t.kind === "other" && t.calls > 0));
}

// URL state ---------------------------------------------------------------------------------------

/** The longest names the API takes. */
const MAX_SYSTEM = 64;
const MAX_TARGET = 255;
const MAX_OPERATION = 32;

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
/** In characters, as the API counts them. */
const longer = (v: string, max: number) => v.length > max && [...v].length > max;

/** The dependency a URL opens, null when it does not name a whole one. */
function parseOpen(params: SearchParams): DependencyId | null {
  const kind = words(first(params.sel_kind))?.kind;
  const system = first(params.sel_system);
  const target = first(params.sel_target);
  const operation = first(params.sel_op);
  if (!kind || !system || longer(system, MAX_SYSTEM) || longer(target, MAX_TARGET) || longer(operation, MAX_OPERATION)) return null;
  return { kind, system, target, operation };
}

/**
 * Reads the page's state from search params. An unknown or invalid value is ignored. The time,
 * environment, app, endpoint and kind are read as the explorer reads them.
 */
export function parseDependenciesQuery(params: SearchParams, defaultEnv: string): DependenciesQuery {
  const { range, from, to, env, app, method, path, dep } = parseTracesQuery(params, defaultEnv);
  const named = parseOpen(params);
  // A dependency the kind filter leaves out is not on the page.
  const open = named && dep && named.kind !== dep ? null : named;
  return {
    range,
    from,
    to,
    env,
    app,
    method,
    path,
    dep,
    open,
    tab: open && isTab(first(params.tab)) ? (first(params.tab) as DependencyTab) : "overview",
    sort: open && first(params.calls) === "latest" ? "latest" : "slowest",
    failed: open !== null && first(params.failed) === "1",
    failedOnly: first(params.failed_only) === "1",
    system: longer(first(params.system), MAX_SYSTEM) ? "" : first(params.system),
    target: longer(first(params.target), MAX_TARGET) ? "" : first(params.target),
    operation: longer(first(params.op), MAX_OPERATION) ? "" : first(params.op),
    order: isOrder(first(params.order)) ? (first(params.order) as TableOrder) : "total",
  };
}

/** The search string of `q`, defaults left out. The environment always goes in, as in `tracesSearch`. */
export function dependenciesSearch(q: DependenciesQuery): string {
  const p = new URLSearchParams();
  const set = (key: string, v: string) => v && p.set(key, v);
  if (q.range !== DEFAULT_RANGE) p.set("range", q.range);
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  p.set("env", envParam(q.env));
  set("app", q.app);
  set("method", q.method);
  set("path", q.path);
  set("dep", q.dep);
  if (q.failedOnly) p.set("failed_only", "1");
  set("system", q.system);
  set("target", q.target);
  set("op", q.operation);
  if (q.order !== "total") p.set("order", q.order);
  if (q.open) {
    p.set("sel_kind", q.open.kind);
    p.set("sel_system", q.open.system);
    set("sel_target", q.open.target);
    set("sel_op", q.open.operation);
    if (q.tab !== "overview") p.set("tab", q.tab);
    if (q.sort === "latest") p.set("calls", "latest");
    if (q.failed) p.set("failed", "1");
  }
  return `?${p}`;
}

/** The page's URL for `q`. */
export function dependenciesHref(project: string, q: DependenciesQuery): string {
  return `${projectHref(project, "dependencies")}${dependenciesSearch(q)}`;
}

/**
 * A route handler of the page for the same state: the table, the summary without the kind, the time
 * over the range, the apps' counts, or the example calls.
 */
export function dependenciesApi(project: string, q: DependenciesQuery, part: "" | "summary" | "timeseries" | "apps" | "latency" | "calls" = ""): string {
  const base = `/api/projects/${encodeURIComponent(project)}/dependencies`;
  if (part === "calls") return `${base}/calls${dependenciesSearch(callsRead(q))}`;
  return `${base}${dependenciesSearch(serverQuery(q))}${part ? `&part=${part}` : ""}`;
}

/** `q` with nothing open. The drawer's choices go with it. */
export const closeDrawer = (q: DependenciesQuery): DependenciesQuery => ({ ...q, open: null, tab: "overview", sort: "slowest", failed: false });

/** What the drawer's Overview, Endpoints and Apps read for the open dependency. */
export type DetailPart = "overview" | "endpoints" | "apps";
/** The route handler of a drawer tab's read: the state's time, scope and open dependency, nothing of the calls' choices. */
export function detailApi(project: string, q: DependenciesQuery, part: DetailPart): string {
  const search = dependenciesSearch({ ...rowsRead(q), dep: "", tab: "overview", sort: "slowest", failed: false });
  return `/api/projects/${encodeURIComponent(project)}/dependencies/detail${search}&part=${part}`;
}

/** Names what the summary shows: the state without the kind and the drawer. */
export const scopeKey = (project: string, q: DependenciesQuery): string => viewKey(project, { ...q, dep: "" });
/** `q` without what the page applies to the rows it read: Failed only, System, Target, Operation and the order. */
const rowsRead = (q: DependenciesQuery): DependenciesQuery => ({ ...q, failedOnly: false, system: "", target: "", operation: "", order: "total" });
/** What the server reads for the table: without the drawer, and without what narrows or orders the rows here. */
const serverQuery = (q: DependenciesQuery): DependenciesQuery => rowsRead(closeDrawer(q));
/** Names what the table read returns: the state without the drawer and what the page applies to the rows. */
export const viewKey = (project: string, q: DependenciesQuery): string => dependenciesHref(project, serverQuery(q));
/** Names what the example calls depend on, which the kind filter is not; "" when nothing is open. */
export const callsKey = (project: string, q: DependenciesQuery): string => (q.open ? dependenciesHref(project, { ...callsRead(q), dep: "" }) : "");
/** What the example calls read: the tab is not part of it. */
const callsRead = (q: DependenciesQuery): DependenciesQuery => ({ ...rowsRead(q), tab: "overview" });

/** The explorer's state for the same time, environment and app, for the helpers and the handler shared with it. */
export function explorerQuery(q: Pick<DependenciesQuery, "range" | "from" | "to" | "env" | "app">): TracesQuery {
  return { ...parseTracesQuery({}, ""), range: q.range, from: q.from, to: q.to, env: q.env, app: q.app };
}

/** Whether a kind, an endpoint or an app is set. The time and the environment are not filters here. */
export const hasFilters = (q: Pick<DependenciesQuery, "app" | "path" | "dep">): boolean => q.app !== "" || q.path !== "" || q.dep !== "";

/** `q` without its kind, endpoint, app and the filters of the rows, and with the drawer closed. The order stays. */
export const clearFilters = (q: DependenciesQuery): DependenciesQuery => ({ ...closeDrawer(q), app: "", method: "", path: "", dep: "", failedOnly: false, system: "", target: "", operation: "" });

/** Whether Failed only, System, Target or Operation narrows the rows read. */
export const rowsFiltered = (q: Pick<DependenciesQuery, "failedOnly" | "system" | "target" | "operation">): boolean => q.failedOnly || q.system !== "" || q.target !== "" || q.operation !== "";
/** `q` without the filters of the rows. */
export const clearRowFilters = (q: DependenciesQuery): DependenciesQuery => ({ ...q, failedOnly: false, system: "", target: "", operation: "" });

/** The sidebar's filters, which its Reset clears: the kind, the app and Failed only. The time and the environment stay. */
export const facetsSet = (q: Pick<DependenciesQuery, "app" | "dep" | "failedOnly">): number => [q.dep !== "", q.app !== "", q.failedOnly].filter(Boolean).length;
export const clearFacets = (q: DependenciesQuery): DependenciesQuery => ({ ...closeDrawer(q), app: "", dep: "", failedOnly: false });

/** The rows the table shows: with Failed only those with a failed call, and those of the System, Target and Operation picked. */
export const filterRows = <T extends Pick<DependencyRow, "errors" | "system" | "target" | "operation">>(
  rows: readonly T[],
  q: Pick<DependenciesQuery, "failedOnly" | "system" | "target" | "operation">,
): readonly T[] =>
  rowsFiltered(q)
    ? rows.filter((r) => (!q.failedOnly || r.errors > 0) && (!q.system || r.system === q.system) && (!q.target || r.target === q.target) && (!q.operation || r.operation === q.operation))
    : rows;

/** What a row is ordered by for each column; `p95` needs the latency read, and a row without one goes last. */
const orderValue: Record<TableOrder, (r: DependencyRow, p95: number | null) => number | null> = {
  total: (r) => r.total_ms,
  calls: (r) => r.calls,
  failed: (r) => r.errors,
  per_request: (r) => r.calls_per_request,
  average: (r) => r.avg_ms,
  slowest: (r) => r.max_ms,
  p95: (_r, p95) => p95,
  share: (r) => r.share_of_request_ms,
};

/** The rows in the table's order, largest first; a tie keeps the API's order (total time). */
export function sortRows(rows: readonly DependencyRow[], order: TableOrder, p95Of: (r: DependencyRow) => number | null = () => null): readonly DependencyRow[] {
  if (order === "total") return rows;
  const value = orderValue[order];
  return rows
    .map((r, i) => ({ r, i, v: value(r, p95Of(r)) }))
    .sort((a, b) => (a.v === null ? (b.v === null ? a.i - b.i : 1) : b.v === null ? -1 : b.v - a.v || a.i - b.i))
    .map((x) => x.r);
}

// Dependencies ------------------------------------------------------------------------------------

/** Names a dependency, as a list key and to compare two. */
export const dependencyKey = (d: DependencyId): string => JSON.stringify([d.kind, d.system, d.target, d.operation]);

/** The small dependencies of one kind that the SDK or ingest counted together; none of their calls can be listed. */
export const isGrouped = (d: DependencyId): boolean => d.system === "other" && d.target === "" && d.operation === "";

/** What a dependency is called: `postgresql · payments`, `api.stripe.com`. */
export function dependencyName(d: DependencyId): string {
  if (isGrouped(d)) return words(d.kind)?.grouped ?? "Other calls";
  if (d.kind === "http") return d.target || "HTTP";
  return [d.system, d.target].filter(Boolean).join(" · ");
}

/** The drawer's title: `POST api.stripe.com`. */
export const dependencyTitle = (d: DependencyId): string => [d.operation, dependencyName(d)].filter(Boolean).join(" ");

/** Whether the calls of `open`, which has no operation, may include those of rows that have one: an empty operation asks the API for every one. */
export function mixesOperations(open: DependencyId, rows: readonly DependencyId[]): boolean {
  return open.operation === "" && rows.some((r) => r.operation !== "" && r.kind === open.kind && r.system === open.system && r.target === open.target);
}

// Numbers -----------------------------------------------------------------------------------------

type Times = Pick<Dependencies, "request_ms" | "kinds">;

/** The request time no counted call explains, never below 0. `d` must be an answer without a kind filter. */
export function ownCodeMs(d: Times): number {
  return Math.max(0, d.request_ms - d.kinds.reduce((sum, k) => sum + k.total_ms, 0));
}

/** Its share of the request time; null without any. */
export const ownCodeShare = (d: Times): number | null => (d.request_ms > 0 ? ratio(ownCodeMs(d), d.request_ms) : null);

/** A share of the request time; it can pass 100%, because calls can run at the same time. */
export const shareText = (share: number | null, digits = 1): string => (share === null ? "–" : formatPercent(share, { digits }));

/** How long one call took: `0.9 ms`, `14 ms`, `4.21 s`. */
export function callDuration(ms: number): string {
  if (!(ms > 0) || ms >= 10) return formatLatency(ms);
  return ms < 0.05 ? "<0.1 ms" : `${ms.toFixed(1).replace(/\.0$/, "")} ms`;
}

/** A total: `0.9 ms`, `36 s`, `2m 12s`, `5h 12m`. */
export function timeSpent(ms: number): string {
  if (!(ms >= 9995)) return callDuration(ms);
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const count = (n: number): string => n.toLocaleString("en-US");
/** `1 call`, `264,127 calls`. */
export const counted = (n: number, word: string): string => `${count(n)} ${word}${n === 1 ? "" : "s"}`;

// Chart -------------------------------------------------------------------------------------------

type KindTimes = Pick<DependencyTime, "db_ms" | "http_ms" | "cache_ms" | "queue_ms" | "other_ms">;
const KIND_MS: Record<DependencyKind, keyof KindTimes> = { db: "db_ms", http: "http_ms", cache: "cache_ms", queue: "queue_ms", other: "other_ms" };
const callsMs = (t: KindTimes): number => Object.values(KIND_MS).reduce((n, k) => n + Math.max(0, t[k]), 0);

/**
 * A bucket's two layers, in summed milliseconds: `calls` is the dependency time (that kind's only
 * when one is picked), `own` is own code, with the other kinds' time when one is picked. Together
 * they are own code plus every call, which can pass the request time when calls run at once.
 */
export function chartLayers(p: KindTimes & Pick<DependencyTime, "app_ms">, dep: DependencyKind | ""): { own: number; calls: number } {
  const all = callsMs(p);
  const calls = dep ? Math.max(0, p[KIND_MS[dep]]) : all;
  return { own: Math.max(0, p.app_ms) + (all - calls), calls };
}

/** Own code's share of the request time of a timeseries' totals; null without any. */
export const ownCodeShareOf = (t: Pick<DependencyTime, "app_ms" | "request_ms">): number | null => (t.request_ms > 0 ? ratio(t.app_ms, t.request_ms) : null);

/**
 * The timeseries as the buckets Explore's chart helpers take (their zoom, span and tick reading needs
 * only the times): the requests are kept; the status fields are not used here.
 */
export function timelineOf(t: Pick<DependencyTimeseries, "from" | "to" | "bucket_seconds" | "points">): RequestTimeline {
  return {
    from: t.from,
    to: t.to,
    bucket_seconds: t.bucket_seconds,
    buckets: (t.points ?? []).map((p) => ({ ts: p.ts, requests: p.requests, successful: 0, client_errors: 0, server_errors: 0 })),
  };
}

// Example calls -----------------------------------------------------------------------------------

/**
 * A URL as a title shows it, without its scheme, credentials, query and fragment, which can hold
 * secrets. "" for one whose parts cannot be told apart for certain.
 */
function bareUrl(url: string): string {
  const text = url.replace(/[\t\r\n]/g, "").trim();
  const scheme = /^[a-z][a-z0-9+.-]*:[/\\]{2,}/i.exec(text)?.[0] ?? "";
  if (scheme ? !URL.canParse(text) : text.includes("@")) return "";
  const [address] = text.slice(scheme.length).split(/[?#]/, 1);
  const end = address.search(/[/\\]/);
  const authority = end < 0 ? address : address.slice(0, end);
  const path = end < 0 ? "" : address.slice(end);
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  // `user:12/34@host`: a password with one of `/?#` in it reads as a port and what follows it.
  const after = path || text.slice(scheme.length + address.length);
  if (/:\d*$/.test(authority) && after.includes("@")) return "";
  if (scheme) {
    // The parser must find the same host, however it writes one (`münchen.de`, `127.1`).
    const { protocol, hostname } = new URL(text);
    const alone = `${protocol}//${host}`;
    if (!URL.canParse(alone) || new URL(alone).hostname !== hostname) return "";
  }
  return host + path;
}

/**
 * What a stored call is called. A call does not say its own kind, so `open`, the dependency it was
 * asked for, does: an HTTP call is its operation and URL, any other one its span's name.
 */
export function callTitle(span: Pick<DependencySpan, "name" | "attributes">, open: DependencyId): string {
  const url = open.kind === "http" ? bareUrl(span.attributes?.["url.full"] || span.attributes?.["http.url"] || "") : "";
  if (url) return [open.operation, url].filter(Boolean).join(" ");
  return span.name || "Unnamed call";
}

/** When a call started, in `tz`: `14:57:47` today, else `27 Dec 14:57:47`. */
export function callTime(iso: string, now: number, tz: string): string {
  const at = Date.parse(iso);
  const stamp = traceStamp(iso, tz);
  return !Number.isNaN(at) && sameDay(at, now, tz) ? stamp.slice(stamp.lastIndexOf(" ") + 1) : stamp;
}

/** Who made a call and when: `Called by POST /v1/charges at 14:57:47`. */
export function calledBy(c: Pick<ExampleCall, "method" | "path" | "start">, now: number, tz: string): string {
  return `Called ${c.path ? `by ${`${c.method} ${c.path}`.trim()} ` : ""}at ${callTime(c.start, now, tz)}`;
}

/** The call's trace, with its span selected. */
export const callHref = (project: string, c: Pick<ExampleCall, "trace_id" | "span_id" | "start">): string =>
  spanRowHref(project, { trace_id: c.trace_id, span_id: c.span_id, first: c.start });

// States ------------------------------------------------------------------------------------------

const RANGE_WORDS: Record<QueryRange, string> = { "1h": "in the last hour", "6h": "in the last 6 hours", "24h": "in the last 24 hours", "7d": "in the last 7 days" };

/**
 * What the no-match box says, naming everything the page is narrowed to. `requests` are the ones
 * counted there: without any, nothing is said about what they called. `app` is the app's name, ""
 * when it is not known.
 */
export function noMatch(q: DependenciesQuery, requests: number, app: string): { title: string; text: string } {
  const kind = words(q.dep);
  const where = [q.path && ` to ${q.method} ${q.path}`, q.app && ` in ${app ? `the ${app} app` : "this app"}`, q.env && ` in ${q.env}`].filter(Boolean).join("");
  const when = q.from && q.to ? "in this time range" : RANGE_WORDS[q.range];
  if (requests === 0) return { title: "No requests counted", text: `No requests${where} were counted ${when}.` };
  return { title: kind?.none ?? "No dependency calls", text: `Your requests${where} didn’t call ${kind?.one ?? "a dependency"} ${when}.` };
}

/** Where a page without filters finds what the last 7 days hold, and what its button says it changes. */
export function wider(q: DependenciesQuery): { label: string; query: DependenciesQuery } {
  const query: DependenciesQuery = { ...closeDrawer(q), range: "7d", from: "", to: "", env: "" };
  if (!q.env) return { label: "Show the last 7 days", query };
  return { label: q.range === "7d" && !q.from ? "Show all environments" : "Show 7 days in all environments", query };
}

/** The table's footer; `more` are the dependencies past the ones it lists. */
export function footerText(shown: number, more: number): string {
  const all = `${count(shown + more)} ${shown + more === 1 ? "dependency" : "dependencies"}`;
  return more > 0 ? `Showing the top ${count(shown)} of ${all} by total time` : all;
}

/** The fields an export writes for each dependency, as the API names them. */
export const DEPENDENCY_EXPORT_COLUMNS = [
  "kind",
  "system",
  "target",
  "operation",
  "requests",
  "calls",
  "errors",
  "calls_per_request",
  "avg_ms",
  "max_ms",
  "total_ms",
  "share_of_request_ms",
  "share_of_requests",
] as const satisfies readonly (keyof DependencyRow)[];

/** The rows the table shows, as CSV, one dependency each. */
export function dependenciesCsv(rows: readonly DependencyRow[]): string {
  const lines = [DEPENDENCY_EXPORT_COLUMNS.join(",")];
  for (const r of rows) lines.push(DEPENDENCY_EXPORT_COLUMNS.map((c) => csvField(r[c])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** The rows the table shows, as pretty JSON, only the exported fields. */
export function dependenciesJson(rows: readonly DependencyRow[]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(DEPENDENCY_EXPORT_COLUMNS.map((c) => [c, r[c] ?? null]))),
    null,
    2,
  );
}
