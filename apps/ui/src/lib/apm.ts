// The Performance section's Overview and Explorer. Pure helpers, unit-tested in apm.test.ts: the
// URL state, which requests the Explorer selects (slow, or failed), and the correlations: which
// attribute values are over-represented in the selection against every request of the scope,
// read from two facet counts per field.
import { RANGE_LABEL } from "./consumers";
import type { DependencyRow, EndpointTraffic, QueryRange, RequestFacetField } from "./identity";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";
import { DEFAULT_RANGE, TRAFFIC_RANGES, formatLatency } from "./traffic";

export type PerfTab = "overview" | "explorer";
/** What the Explorer selects: requests slower than a threshold, or failed requests. */
export type PerfMode = "duration" | "errors";

export interface PerfQuery {
  range: QueryRange;
  env: string;
  tab: PerfTab;
  mode: PerfMode;
  /** Duration mode: the threshold in ms; 0 means the scope's p95. */
  slow: number;
  /** Errors mode: which failures, 5xx or 4xx. */
  fail: "5xx" | "4xx";
}

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The longest threshold the Explorer takes: 10 minutes. */
export const MAX_SLOW_MS = 600_000;

/** Reads the page state; anything unknown falls back to the default. */
export function parsePerfQuery(params: SearchParams): PerfQuery {
  const range = first(params.range);
  const slow = Number(first(params.slow));
  const env = (first(params.env) ?? "").trim();
  return {
    range: TRAFFIC_RANGES.includes(range as QueryRange) ? (range as QueryRange) : DEFAULT_RANGE,
    env: env.length <= 64 && env !== "all" ? env : "",
    tab: first(params.tab) === "explorer" ? "explorer" : "overview",
    mode: first(params.mode) === "errors" ? "errors" : "duration",
    slow: Number.isInteger(slow) && slow > 0 && slow <= MAX_SLOW_MS ? slow : 0,
    fail: first(params.fail) === "4xx" ? "4xx" : "5xx",
  };
}

/** The page URL for `q`, defaults left out (a range and env always go in, as on Traffic). */
export function perfHref(project: string, q: Partial<PerfQuery>): string {
  const p = new URLSearchParams();
  if (q.range) p.set("range", q.range);
  if (q.env !== undefined) p.set("env", envParam(q.env));
  if (q.tab === "explorer") {
    p.set("tab", "explorer");
    if (q.mode === "errors") {
      p.set("mode", "errors");
      if (q.fail === "4xx") p.set("fail", "4xx");
    } else if (q.slow) p.set("slow", String(q.slow));
  }
  const s = p.toString();
  return `${projectHref(project, "performance")}${s ? `?${s}` : ""}`;
}

/** The scope in words: `the last 24 hours in production`. */
export const perfScope = (q: Pick<PerfQuery, "range" | "env">) => `the last ${RANGE_LABEL[q.range]}${q.env && q.env !== "all" ? ` in ${q.env}` : ""}`;

/** The scope's conditions for request reads: the environment, when one is picked. */
export const scopeConds = (q: Pick<PerfQuery, "env">): string[] => (q.env && q.env !== "all" ? [`env:eq:${q.env}`] : []);

/** The selection's condition: slower than `slowMs`, or a 5xx / 4xx status. */
export function selectionCond(q: Pick<PerfQuery, "mode" | "fail">, slowMs: number): string {
  return q.mode === "errors" ? `status:eq:${q.fail}` : `latency:gt:${Math.max(0, Math.round(slowMs))}`;
}

/** The selection in words: `requests slower than 412 ms`, `failed requests (5xx)`. */
export function selectionText(q: Pick<PerfQuery, "mode" | "fail">, slowMs: number): string {
  return q.mode === "errors" ? `failed requests (${q.fail})` : `requests slower than ${formatLatency(slowMs)}`;
}

/** Threshold presets for Duration mode, from the scope's percentiles. */
export function slowPresets(p: { p50_ms: number; p75_ms?: number; p95_ms: number; p99_ms: number }): { label: string; ms: number }[] {
  const out = [
    { label: "p50", ms: p.p50_ms },
    { label: "p75", ms: p.p75_ms ?? 0 },
    { label: "p95", ms: p.p95_ms },
    { label: "p99", ms: p.p99_ms },
  ].filter((x) => x.ms > 0);
  return out.map((x) => ({ ...x, ms: Math.max(1, Math.round(x.ms)) }));
}

/** The fields the Explorer correlates, with their labels. Status only in Duration mode (Errors selects by it). */
export const CORRELATE_FIELDS: readonly { field: RequestFacetField; label: string }[] = [
  { field: "release", label: "release" },
  { field: "path", label: "endpoint" },
  { field: "consumer", label: "consumer" },
  { field: "consumer_group", label: "consumer group" },
  { field: "app", label: "app" },
  { field: "env", label: "env" },
  { field: "method", label: "method" },
  { field: "status", label: "status" },
];

export const correlateFields = (mode: PerfMode) => CORRELATE_FIELDS.filter((f) => mode === "duration" || f.field !== "status");

/** One facet count. */
export interface FacetCount {
  value: string;
  label: string;
  count: number;
}

export type Impact = "high" | "medium" | "low";

/** One attribute value with its share of the selection and of the baseline. */
export interface Correlation {
  field: RequestFacetField;
  fieldLabel: string;
  value: string;
  label: string;
  selection: number;
  baseline: number;
  selectionShare: number;
  baselineShare: number;
  /** How many points more of the selection than of the baseline it has, 0 to 1. */
  score: number;
  impact: Impact;
}

/** A value has to be at least this share of the selection to be listed. */
export const MIN_SELECTION_SHARE = 0.05;
/** And at least this many points more of the selection than of the baseline: less is noise. */
export const MIN_SCORE = 0.05;

/** The impact of a score: high from 0.3, medium from 0.15, else low. */
export const impactOf = (score: number): Impact => (score >= 0.3 ? "high" : score >= 0.15 ? "medium" : "low");

/**
 * The over-represented values of one field: each value's share of the selection against its share
 * of the baseline (every request of the scope, the selection included). Listed when it is at least
 * MIN_SELECTION_SHARE of the selection and more of the selection than of the baseline.
 */
export function correlate(
  field: { field: RequestFacetField; label: string },
  selection: readonly FacetCount[],
  baseline: readonly FacetCount[],
  selectionTotal: number,
  baselineTotal: number,
): Correlation[] {
  if (selectionTotal <= 0 || baselineTotal <= 0) return [];
  const base = new Map(baseline.map((b) => [b.value, b.count]));
  return selection
    .map((s) => {
      const b = Math.max(base.get(s.value) ?? 0, s.count);
      const selectionShare = s.count / selectionTotal;
      const baselineShare = b / baselineTotal;
      const score = selectionShare - baselineShare;
      return {
        field: field.field,
        fieldLabel: field.label,
        value: s.value,
        label: s.label || s.value || "(none)",
        selection: s.count,
        baseline: b,
        selectionShare,
        baselineShare,
        score,
        impact: impactOf(score),
      };
    })
    .filter((c) => c.selectionShare >= MIN_SELECTION_SHARE && c.score >= MIN_SCORE);
}

/** Every field's correlations, highest score first; ties by the larger selection. */
export const rankCorrelations = (rows: readonly Correlation[]): Correlation[] => [...rows].sort((a, b) => b.score - a.score || b.selection - a.selection || a.label.localeCompare(b.label));

/** The sum of a facet's counts: the requests it covers. */
export const facetTotal = (values: readonly FacetCount[] | null | undefined) => (values ?? []).reduce((n, v) => n + v.count, 0);

const pct = (v: number) => `${Math.round(v * 100)}%`;

/** The headline of the strongest correlation: `92% of requests slower than 1.2 s are release = 2.14.0, against 31% of all requests.` */
export function insightText(top: Correlation | undefined, what: string, selected: number): string {
  if (!selected) return `No ${what} in this window.`;
  if (!top) return `${selected.toLocaleString("en-US")} ${what}, and no attribute value stands out against all requests.`;
  return `${selected.toLocaleString("en-US")} ${what}. ${pct(top.selectionShare)} of them have ${top.fieldLabel} = ${top.label}, against ${pct(top.baselineShare)} of all requests.`;
}

/** The Explore condition of a correlation's value. */
export const valueCond = (c: Pick<Correlation, "field" | "value">) => `${c.field === "consumer_group" ? "consumer_group" : c.field}:eq:${c.value}`;

// Overview ---------------------------------------------------------------------------------

/** A change against the previous period, in words and tone: `+12% vs previous`, worse is `bad`. */
export function deltaText(now: number, before: number | null | undefined, lowerIsBetter: boolean, unit: "pct" | "ms" | "pts" = "pct"): { text: string; tone: "good" | "bad" | "flat" } | null {
  if (before === null || before === undefined || !Number.isFinite(before) || !Number.isFinite(now)) return null;
  let text: string;
  let diff: number;
  if (unit === "ms") {
    diff = now - before;
    if (Math.abs(diff) < 1) return { text: "no change vs previous", tone: "flat" };
    text = `${diff > 0 ? "+" : "−"}${formatLatency(Math.abs(diff))} vs previous`;
  } else if (unit === "pts") {
    diff = now - before;
    if (Math.abs(diff) < 0.005) return { text: "no change vs previous", tone: "flat" };
    text = `${diff > 0 ? "+" : "−"}${Math.abs(diff).toFixed(2)} vs previous`;
  } else {
    if (before === 0) return null;
    diff = (now - before) / before;
    if (Math.abs(diff) < 0.005) return { text: "no change vs previous", tone: "flat" };
    text = `${diff > 0 ? "+" : "−"}${Math.abs(diff * 100).toFixed(1)}% vs previous`;
  }
  const worse = lowerIsBetter ? diff > 0 : diff < 0;
  return { text, tone: worse ? "bad" : "good" };
}

/** The top dependencies of a kind by total time, with each one's share of the kind's time. */
export function topDependencies(rows: readonly DependencyRow[] | null | undefined, limit = 3): { row: DependencyRow; share: number }[] {
  const list = [...(rows ?? [])].filter((r) => r.total_ms > 0).sort((a, b) => b.total_ms - a.total_ms);
  const total = list.reduce((n, r) => n + r.total_ms, 0);
  return list.slice(0, limit).map((row) => ({ row, share: total ? row.total_ms / total : 0 }));
}

/** A dependency's name in a list: the operation on the target, or the target. */
export function dependencyLabel(r: Pick<DependencyRow, "target" | "operation" | "system">): string {
  return r.operation ? (r.target ? `${r.operation} ${r.target}` : r.operation) : r.target || r.system || "(unknown)";
}

/** The endpoints by time spent, with requests per minute and each one's share of the time. */
export function endpointsByTime(endpoints: readonly EndpointTraffic[] | null | undefined, minutes: number): { ep: EndpointTraffic; perMin: number; share: number }[] {
  const list = [...(endpoints ?? [])].filter((e) => e.requests > 0 && !e.discovered_only);
  const time = (e: EndpointTraffic) => e.total_time_ms ?? e.requests * e.p50_ms;
  const total = list.reduce((n, e) => n + time(e), 0);
  return list
    .sort((a, b) => time(b) - time(a) || b.requests - a.requests)
    .map((ep) => ({ ep, perMin: minutes > 0 ? ep.requests / minutes : 0, share: total ? time(ep) / total : 0 }));
}

/** The minutes in a range. */
export const RANGE_MINUTES: Record<QueryRange, number> = { "1h": 60, "6h": 360, "24h": 1440, "7d": 10_080 };
