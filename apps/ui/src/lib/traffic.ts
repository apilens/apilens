// The Traffic page (#592): requests, errors and latency of a project over a range and an
// environment, a status-split timeseries and the endpoints table. Pure helpers (URL state,
// formatting, chart geometry), unit-tested in traffic.test.ts.
import { isAppId } from "./capture-policy";
import { RANGE_LABEL, formatCount, niceMax } from "./consumers";
import { exploreHrefFor } from "./explore";
import { type ExploreRange, parseRange, rangeMs, rangeWords as exploreRangeWords } from "./explore-query";
import { type SummaryPart, errorShare } from "./explore-timeline";
import type { EndpointTraffic, NamedApp, QueryRange, TrafficPoint, TrafficSummary } from "./identity";
import { envParam } from "./scope-defaults";
import { projectHref } from "./routes";
import { type MetricCond, metricParam, parseMetricParams } from "./traffic-metrics";

export const TRAFFIC_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
export const DEFAULT_RANGE: QueryRange = "24h";
/** How many endpoints the table asks for (the API's largest page); the table pages them. */
export const ENDPOINTS_LIMIT = 500;
/** How often the page reads again while live. */
export const LIVE_INTERVAL_MS = 30_000;
/** The longest environment name the API takes. */
const MAX_ENV = 64;

/**
 * The page's state, all of it in the URL: `?range=&env=&app=`. An empty env means all
 * environments; an empty app (an app id, #976) means all apps.
 */
export interface TrafficState {
  range: QueryRange;
  /**
   * A relative range that isn't one of the API's (`?range=10m`, `30m`, `3h`): its window ends now
   * and `range` is the API range that holds it. Absent for the API's own ranges.
   */
  last?: ExploreRange;
  env: string;
  app: string;
  /** The filter bar's method (upper case) and route template; "" or absent means all. */
  method?: string;
  path?: string;
  /** A window picked on the chart (RFC 3339, both or neither); it replaces the range's window. */
  from?: string;
  to?: string;
  /** One consumer's requests only (the consumer id the SDK reports); "" or absent means all. */
  consumer?: string;
  /** Status codes: classes and codes, comma-separated (`4xx`, `2xx,3xx`, `404`); "" or absent means all. */
  status?: string;
  /** Conditions on the endpoints table's numbers (`?m=p95:gt:500`): rows that don't meet them are left out. */
  metrics?: MetricCond[];
  /** The saved view the page is on (`?view=`, a UUID); every link keeps it, as Explore's do. */
  view?: string;
}

/** The longest consumer id the API takes. */
const MAX_CONSUMER = 256;
/** A status filter the API takes: classes (4xx) and codes (404), comma-separated. */
const STATUS_RE = /^[1-5](xx|[0-9]{2})(,[1-5](xx|[0-9]{2}))*$/;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
/** The longest window the API reads (7 days). */
const MAX_WINDOW_MS = 7 * 24 * 3_600_000;

/** `?from=&to=` when both are valid instants in order and at most 7 days apart, else neither. */
function parseWindow(from: string, to: string): { from: string; to: string } {
  const f = Date.parse(from);
  const t = Date.parse(to);
  return ISO_RE.test(from) && ISO_RE.test(to) && f < t && t - f <= MAX_WINDOW_MS ? { from, to } : { from: "", to: "" };
}

/** Longest route template a filter carries, as the API takes. */
const MAX_PATH = 1024;
const METHOD_RE = /^[A-Za-z]{1,16}$/;

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Reads the page state from search params; anything unknown falls back to the default. */
export function parseTrafficQuery(params: SearchParams): TrafficState {
  const range = first(params.range);
  const env = (first(params.env) ?? "").trim();
  return {
    ...trafficRangeOf(range),
    env: env.length <= MAX_ENV ? env : "",
    app: parseAppParam(params.app),
    method: METHOD_RE.test(first(params.method) ?? "") ? (first(params.method) ?? "").toUpperCase() : "",
    path: (() => {
      const v = (first(params.path) ?? "").trim();
      return v.startsWith("/") && v.length <= MAX_PATH ? v : "";
    })(),
    ...parseWindow((first(params.from) ?? "").trim(), (first(params.to) ?? "").trim()),
    consumer: (() => {
      const v = (first(params.consumer) ?? "").trim();
      return v.length <= MAX_CONSUMER ? v : "";
    })(),
    metrics: parseMetricParams(params.m),
    status: (() => {
      const v = (first(params.status) ?? "").trim().toLowerCase();
      return v.length <= 256 && STATUS_RE.test(v) ? v : "";
    })(),
    // Only a page on a saved view says so (TrafficState.view is optional).
    ...(VIEW_RE.test(first(params.view) ?? "") ? { view: first(params.view) ?? "" } : {}),
  };
}

const VIEW_RE = /^[0-9a-f-]{36}$/i;

/** The longest relative range the API reads (7 days). */
const MAX_LAST_MS = 7 * 24 * 3_600_000;

/**
 * A `?range=` as Traffic reads it: one of the API's ranges, or a relative range up to 7 days kept
 * as `last` and read through the smallest API range that holds it; anything else is the default.
 */
export function trafficRangeOf(v: string | undefined): { range: QueryRange; last?: ExploreRange } {
  if (TRAFFIC_RANGES.includes(v as QueryRange)) return { range: v as QueryRange };
  const raw = (v ?? "").trim().toLowerCase();
  const token = /^\d{1,5}[mhd]$/.test(raw) && rangeMs(raw) <= MAX_LAST_MS ? parseRange(raw) : null;
  if (!token) return { range: DEFAULT_RANGE };
  if (TRAFFIC_RANGES.includes(token as QueryRange)) return { range: token as QueryRange };
  const ms = rangeMs(token);
  const holder = TRAFFIC_RANGES.find((r) => rangeMs(r) >= ms) ?? "7d";
  return { range: holder, last: token };
}

/** The range as the URL and the time picker say it: `last` when set, else `range`. */
export const shownRange = (q: Pick<TrafficState, "range" | "last">): string => q.last ?? q.range;

/**
 * The window the reads ask for: a picked window as it is, a relative range (`last`) ending now,
 * else nothing (the range's own window).
 */
export function readWindow(q: Pick<TrafficState, "last" | "from" | "to">, now = Date.now()): { from?: string; to?: string } {
  if (q.from && q.to) return { from: q.from, to: q.to };
  if (!q.last) return {};
  const iso = (t: number) => new Date(Math.floor(t / 1000) * 1000).toISOString().replace(".000Z", "Z");
  return { from: iso(now - rangeMs(q.last)), to: iso(now) };
}

/**
 * The time of `q` as the Traces page takes it. One of the API's ranges stays relative; another
 * relative range (`last`) becomes its window ending `now`; a picked window keeps its end and starts
 * at most 7 days before it. Both ends have seconds, which the Traces page requires.
 */
export function tracesWindow(q: Pick<TrafficState, "range" | "last" | "from" | "to">, now = Date.now()): { range: QueryRange; from: string; to: string } {
  const { from, to } = readWindow(q, now);
  if (!from || !to) return { range: q.range, from: "", to: "" };
  const end = Math.floor(Date.parse(to) / 1000) * 1000;
  const start = Math.max(Math.ceil(Date.parse(from) / 1000) * 1000, end - MAX_WINDOW_MS);
  const iso = (t: number) => new Date(t).toISOString().replace(".000Z", "Z");
  return { range: q.range, from: iso(start), to: iso(end) };
}

/** The range in words: `24 hours`, `10 minutes`. */
const rangeLabel = (q: Pick<TrafficState, "range" | "last">): string => (q.last ? exploreRangeWords(q.last) : RANGE_LABEL[q.range]);

/** A page's `?app=` (#976): an app id, lower-cased, else "" for all apps. */
export function parseAppParam(v: string | string[] | undefined): string {
  const app = (first(v) ?? "").trim();
  return isAppId(app) ? app.toLowerCase() : "";
}

/**
 * The app filter's options (#976): All apps first, then the project's apps. A shared link may name
 * an app the project no longer lists; it stays selectable as an unknown app, so the picker never
 * names a different scope than the one read.
 */
export function appOptions(apps: readonly NamedApp[], current: string): { value: string; label: string }[] {
  const options = [{ value: "", label: "All apps" }, ...apps.map((a) => ({ value: a.id, label: a.name }))];
  if (current && !apps.some((a) => a.id === current)) options.push({ value: current, label: "Unknown app" });
  return options;
}

/** The name of app `id` among `apps`, for the App column and the scope in words. */
export function appName(apps: readonly NamedApp[] | null | undefined, id: string): string {
  return apps?.find((a) => a.id === id)?.name ?? "Unknown app";
}

function scopeParams(q: Partial<TrafficState>): string {
  const p = new URLSearchParams();
  if (q.range) p.set("range", q.last ?? q.range);
  if (q.env !== undefined) p.set("env", envParam(q.env));
  if (q.app) p.set("app", q.app);
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** The page URL for `q`, leaving defaults out; a range and env always go in, a URL without them reads the smart defaults (#993). */
export function trafficHref(project: string, q: Partial<TrafficState>): string {
  const s = scopeParams(q);
  const p = new URLSearchParams(s.slice(1));
  if (q.method) p.set("method", q.method);
  if (q.path) p.set("path", q.path);
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  if (q.consumer) p.set("consumer", q.consumer);
  if (q.status) p.set("status", q.status);
  for (const m of q.metrics ?? []) p.append("m", metricParam(m));
  if (q.view) p.set("view", q.view);
  const all = p.toString();
  return `${projectHref(project, "traffic")}${all ? `?${all}` : ""}`;
}

/**
 * An endpoint's requests in Explore, keeping the range, window and environment; with `app` it is
 * that app's endpoint (a Traffic row is one app's endpoint, #976).
 */
export function endpointHref(project: string, ep: Pick<EndpointTraffic, "method" | "path">, q: Partial<TrafficState>): string {
  return exploreHrefFor(project, { range: (q.last ?? q.range ?? DEFAULT_RANGE) as QueryRange, env: q.env, app: q.app, method: ep.method, path: ep.path, from: q.from, to: q.to });
}

/**
 * The scope in words, for empty states and chart summaries: `the last 24 hours in production`,
 * then `for Billing` when one app is in scope (`appLabel` is its name).
 */
export function scopeText(q: Pick<TrafficState, "range" | "last" | "env" | "from" | "to"> & { app?: string }, appLabel?: string): string {
  const when = q.from && q.to ? "the selected window" : `the last ${rangeLabel(q)}`;
  return `${when}${q.env ? ` in ${q.env}` : ""}${q.app && appLabel ? ` for ${appLabel}` : ""}`;
}

/** The range whose buckets and time labels a window reads at: the smallest that covers it (as the API picks). */
export function windowRange(q: Pick<TrafficState, "range" | "from" | "to">): QueryRange {
  if (!q.from || !q.to) return q.range;
  const span = Date.parse(q.to) - Date.parse(q.from);
  const spans: [QueryRange, number][] = [
    ["1h", 3_600_000],
    ["6h", 6 * 3_600_000],
    ["24h", 24 * 3_600_000],
  ];
  return spans.find(([, ms]) => span <= ms)?.[0] ?? "7d";
}

/** A latency in milliseconds: `<1 ms`, `42 ms`, `1.24 s`, `12.5 s`. */
export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1) return "<1 ms";
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  return `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
}

/** An Apdex score with two decimals; `n/a` when there were no requests to score. */
export function formatApdex(apdex: number | null | undefined): string {
  if (apdex === null || apdex === undefined || !Number.isFinite(apdex)) return "n/a";
  return Math.min(1, Math.max(0, apdex)).toFixed(2);
}

/** The standard Apdex rating band of a score, or null without one. */
export function apdexRating(apdex: number | null | undefined): string | null {
  if (apdex === null || apdex === undefined || !Number.isFinite(apdex)) return null;
  if (apdex >= 0.94) return "Excellent";
  if (apdex >= 0.85) return "Good";
  if (apdex >= 0.7) return "Fair";
  if (apdex >= 0.5) return "Poor";
  return "Unacceptable";
}

/** A timeseries bucket split by status class for the stacked chart: successful, 4xx, 5xx. */
export interface StatusRow {
  ts: string;
  successful: number;
  client_errors: number;
  server_errors: number;
}

export function statusRows(points: readonly TrafficPoint[]): StatusRow[] {
  return points.map((p) => ({
    ts: p.ts,
    successful: Math.max(0, p.requests - p.client_errors - p.server_errors),
    client_errors: p.client_errors,
    server_errors: p.server_errors,
  }));
}

/**
 * The plot width to draw at: the measured width of the chart's box, or null while it is not
 * known (server render, before layout) or reported as zero or negative (a hidden or detached box:
 * the v1 recharts `width(-1)` race). With null the chart draws at its fixed viewBox, stretched to
 * the box by CSS, so it is never blank while it waits for a measurement.
 */
export function plotWidth(measured: number | null | undefined): number | null {
  if (measured === null || measured === undefined || !Number.isFinite(measured) || measured < 1) return null;
  return Math.round(measured);
}

/**
 * The `d` of an SVG path drawing `values` as a line in a `width` × `height` box, one point at the
 * centre of each bucket, scaled against `top` (0 at the baseline). A null value is a gap (no data
 * for the bucket, M7 D9): the line breaks there and starts again after it, never drawn through 0.
 * Empty without values.
 */
export function linePath(values: readonly (number | null)[], width: number, height: number, top: number): string {
  if (values.length === 0) return "";
  const slot = width / values.length;
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (v === null || v === undefined) {
      pen = false;
      return;
    }
    d += `${pen ? "L" : "M"}${round(i * slot + slot / 2)},${round(lineY(v, height, top))}`;
    pen = true;
  });
  return d;
}

/**
 * The `d` of the filled band between `min` and `max` (M7 D15: an average line with a min–max band),
 * at the same bucket centres as linePath. Each run of buckets with both bounds is one closed shape;
 * a gap (either bound null) ends it. A run of one bucket is a sliver a quarter slot either side, so
 * a lone sample still shows its spread.
 */
export function bandPath(min: readonly (number | null)[], max: readonly (number | null)[], width: number, height: number, top: number): string {
  const n = Math.min(min.length, max.length);
  if (n === 0) return "";
  const slot = width / n;
  const x = (i: number) => i * slot + slot / 2;
  let d = "";
  let run: number[] = [];
  const flush = () => {
    if (run.length === 1) {
      const i = run[0];
      const hi = round(lineY(max[i] as number, height, top));
      const lo = round(lineY(min[i] as number, height, top));
      d += `M${round(x(i) - slot / 4)},${hi}L${round(x(i) + slot / 4)},${hi}L${round(x(i) + slot / 4)},${lo}L${round(x(i) - slot / 4)},${lo}Z`;
    } else if (run.length > 1) {
      d += run.map((i, k) => `${k === 0 ? "M" : "L"}${round(x(i))},${round(lineY(max[i] as number, height, top))}`).join("");
      d += [...run].reverse().map((i) => `L${round(x(i))},${round(lineY(min[i] as number, height, top))}`).join("");
      d += "Z";
    }
    run = [];
  };
  for (let i = 0; i < n; i++) {
    const lo = min[i];
    const hi = max[i];
    if (lo === null || lo === undefined || hi === null || hi === undefined) flush();
    else run.push(i);
  }
  flush();
  return d;
}

/** The buckets with a value but no neighbour with one: linePath leaves them as a bare move, so charts draw a dot. */
export function isolatedPoints(values: readonly (number | null)[]): number[] {
  const has = (i: number) => i >= 0 && i < values.length && values[i] !== null && values[i] !== undefined;
  return values.flatMap((_, i) => (has(i) && !has(i - 1) && !has(i + 1) ? [i] : []));
}

/**
 * A sparkline's `d` for values that may have gaps: point i at i × width / (n − 1) (the "point"
 * layout, like sparklinePoints), scaled against `top` (default: the largest value), breaking at
 * nulls. Empty when nothing has a value.
 */
export function sparklinePath(values: readonly (number | null)[], width: number, height: number, top?: number): string {
  const known = values.filter((v): v is number => v !== null && v !== undefined);
  if (known.length === 0) return "";
  const max = top !== undefined && top > 0 ? top : Math.max(...known, 0);
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const y = (v: number) => (max > 0 ? height - 1 - (Math.min(v, max) / max) * (height - 2) : height - 1);
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (v === null || v === undefined) {
      pen = false;
      return;
    }
    // A lone point draws as a zero-length stroke, which round caps show as a dot.
    const next = values[i + 1];
    const lone = !pen && (next === null || next === undefined);
    d += `${pen ? "L" : "M"}${round(i * step)},${round(y(v))}${lone ? "h0" : ""}`;
    pen = true;
  });
  return d;
}

/** The y where linePath draws `v` in a box `height` tall scaled against `top` (clamped to the box). */
export function lineY(v: number, height: number, top: number): number {
  const max = top > 0 ? top : 1;
  const n = Number.isFinite(v) ? v : 0;
  return height - (Math.max(0, Math.min(n, max)) / max) * height;
}

/** A round axis top for latencies in ms. */
export const latencyTop = (values: readonly number[]) => niceMax(Math.max(0, ...values));

const round = (n: number) => Math.round(n * 10) / 10;

// Endpoints table sort (#1001) ------------------------------------------------------------------

/** The columns the endpoints table sorts by, as `?sort=` names them. */
export const ENDPOINT_SORT_KEYS = ["endpoint", "app", "requests", "client_errors", "server_errors", "p50", "p95", "apdex"] as const;
export type EndpointSortKey = (typeof ENDPOINT_SORT_KEYS)[number];
export type SortDir = "asc" | "desc";
export interface EndpointSort {
  key: EndpointSortKey;
  dir: SortDir;
}

/** The table's order without `?sort=`: busiest first, as the API lists them. */
export const DEFAULT_ENDPOINT_SORT: EndpointSort = { key: "requests", dir: "desc" };

/** Which way a column sorts first: names A to Z, numbers largest (or, for Apdex, worst) first. */
export function firstDir(key: EndpointSortKey): SortDir {
  return key === "endpoint" || key === "app" || key === "apdex" ? "asc" : "desc";
}

/** Reads `?sort=&dir=`; an unknown column is the default order, an unknown direction the column's first. */
export function parseEndpointSort(params: SearchParams): EndpointSort {
  const key = first(params.sort);
  if (!ENDPOINT_SORT_KEYS.includes(key as EndpointSortKey)) return DEFAULT_ENDPOINT_SORT;
  const dir = first(params.dir);
  return { key: key as EndpointSortKey, dir: dir === "asc" || dir === "desc" ? dir : firstDir(key as EndpointSortKey) };
}

/**
 * The `?sort=&dir=` a column header links to: the column in its first direction, or the other way
 * when it is already the order. The default order leaves both out.
 */
export function nextEndpointSort(current: EndpointSort, key: EndpointSortKey): { sort: string | null; dir: string | null } {
  const dir: SortDir = current.key === key ? (current.dir === "asc" ? "desc" : "asc") : firstDir(key);
  if (key === DEFAULT_ENDPOINT_SORT.key && dir === DEFAULT_ENDPOINT_SORT.dir) return { sort: null, dir: null };
  return { sort: key, dir };
}

/** A header's `aria-sort`: its direction when it is the order, else none. */
export function ariaSort(current: EndpointSort, key: EndpointSortKey): "ascending" | "descending" | undefined {
  if (current.key !== key) return undefined;
  return current.dir === "asc" ? "ascending" : "descending";
}

/**
 * The endpoints in `sort` order; ties keep the API's order (busiest first). An endpoint without an
 * Apdex (no requests) sorts last either way; `appLabel` names a row's app for the App column.
 */
export function sortEndpoints(endpoints: readonly EndpointTraffic[], sort: EndpointSort, appLabel: (id: string) => string = (id) => id): EndpointTraffic[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const value = (e: EndpointTraffic): number | string | null => {
    switch (sort.key) {
      case "endpoint":
        return `${e.path} ${e.method.toUpperCase()}`;
      case "app":
        return appLabel(e.app_id);
      case "requests":
        return e.requests;
      case "client_errors":
        return e.client_errors;
      case "server_errors":
        return e.server_errors;
      case "p50":
        return e.p50_ms;
      case "p95":
        return e.p95_ms;
      case "apdex":
        return e.apdex === null || e.apdex === undefined || !Number.isFinite(e.apdex) ? null : e.apdex;
    }
  };
  return endpoints
    .map((e, i) => ({ e, i, v: value(e) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1;
      const c = typeof a.v === "string" ? a.v.localeCompare(b.v as string) : a.v - (b.v as number);
      return c !== 0 ? c * sign : a.i - b.i;
    })
    .map((x) => x.e);
}

// Path search (#1003) ----------------------------------------------------------------------------

/** The longest path search the table takes. */
export const MAX_ENDPOINT_SEARCH = 200;

/** Reads the endpoints table's path search, `?q=`: trimmed, "" for none. */
export function parseEndpointSearch(params: SearchParams): string {
  return (first(params.q) ?? "").trim().slice(0, MAX_ENDPOINT_SEARCH);
}

/**
 * The endpoints whose path (or `METHOD path`) contains `search`, ignoring case; every endpoint
 * without a search.
 */
export function searchEndpoints(endpoints: readonly EndpointTraffic[], search: string): EndpointTraffic[] {
  const needle = search.trim().toLowerCase();
  if (!needle) return [...endpoints];
  return endpoints.filter((e) => `${e.method.toUpperCase()} ${e.path}`.toLowerCase().includes(needle));
}

export const TRAFFIC_LOAD_FAILED ="We couldn’t load traffic just now.";
export const TIMESERIES_LOAD_FAILED = "We couldn’t load traffic over time just now.";
export const ENDPOINTS_LOAD_FAILED = "We couldn’t load endpoints just now.";

/** Endpoints-table columns hidden until shown from the Columns menu: p95 is the table's latency,
 * p50 and time spent are opt-in. The page renders them hidden from the server. */
export const TRAFFIC_HIDDEN_COLUMNS = ["p50", "spent"] as const;

/** One endpoints-table row as exported (Traffic's Export, CSV and JSON alike). */
export interface EndpointExportRow {
  app: string;
  method: string;
  path: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  apdex: number | null;
  total_time_ms: number | null;
}

/** The endpoints table's rows for Export, in the table's order, each app named. */
export function endpointExportRows(endpoints: readonly EndpointTraffic[], appLabel: (id: string) => string = (id) => id): EndpointExportRow[] {
  return endpoints.map((ep) => ({
    app: ep.app_id ? appLabel(ep.app_id) : "",
    method: ep.method.toUpperCase(),
    path: ep.path,
    requests: ep.requests,
    client_errors: ep.client_errors,
    server_errors: ep.server_errors,
    error_rate: ep.error_rate,
    p50_ms: ep.p50_ms,
    p95_ms: ep.p95_ms,
    apdex: ep.apdex ?? null,
    total_time_ms: ep.total_time_ms ?? null,
  }));
}

/** Export rows as CSV: a header line, then one line per row; fields with commas, quotes or newlines are quoted. */
export function endpointsCsv(rows: readonly EndpointExportRow[]): string {
  const cols: (keyof EndpointExportRow)[] = ["app", "method", "path", "requests", "client_errors", "server_errors", "error_rate", "p50_ms", "p95_ms", "apdex", "total_time_ms"];
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${[cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n")}\n`;
}

/** The range in words without "the": `last 24 hours`, `selected window` (Export, the totals line). */
export function rangeWords(q: Pick<TrafficState, "range" | "last" | "from" | "to">): string {
  return q.from && q.to ? "selected window" : `last ${rangeLabel(q)}`;
}

/**
 * The totals line over Traffic's bars, Explore's (StatusChart `summary`): requests, the error
 * share (5xx, as Explore), p95 and the consumers when known, then the range.
 * `1,003 requests · 1.5% errors · p95 132 ms · 6 consumers · last 7 days`.
 */
export function trafficTotals(s: Pick<TrafficSummary, "requests" | "client_errors" | "server_errors" | "p95_ms">, consumers: number | null): SummaryPart[] {
  const parts: SummaryPart[] = [{ n: formatCount(s.requests), word: s.requests === 1 ? "request" : "requests" }];
  // "errors" as Explore counts them (exploreSummary): the 5xx share; 4xx stay in the legend.
  if (s.requests > 0) parts.push({ n: errorShare(s.server_errors / s.requests), word: "errors" }, { n: formatLatency(s.p95_ms), word: "p95" });
  if (consumers !== null) parts.push({ n: formatCount(consumers), word: consumers === 1 ? "consumer" : "consumers" });
  // No time window: the Time range pill already says it, as on Explore's chart.
  return parts;
}
