// The rule editor's preview (#982): the rule's metric over the last 24 hours of its app and
// environment (`GET /traffic/timeseries`), checked against the threshold being typed, and the
// environment typo check. Pure helpers, unit-tested in rule-preview.test.ts.
import type { AiOverview, AlertCondition, AlertMetric, InstanceEvent, InstanceEventKind, QueryRange, ResourceMetric, ResourcePoint, TrafficPoint } from "./identity";
import { hasSeries, metricValues } from "./incident-metric";

/** How far back the preview looks. */
export const PREVIEW_RANGE: QueryRange = "24h";
/** How long the editor waits after the app or environment changes before it loads the preview. */
export const PREVIEW_DEBOUNCE_MS = 400;

/** Where the preview reads `metric` from: the traffic series, a resources series, instance events, the AI overview or the logs timeline. */
export type PreviewSource =
  | { kind: "traffic" }
  | { kind: "resource"; metric: ResourceMetric }
  | { kind: "events"; events: InstanceEventKind[] }
  | { kind: "ai" }
  | { kind: "logs"; level: "error" | "warning" };

const RESOURCE_SERIES: Partial<Record<AlertMetric, ResourceMetric>> = {
  cpu_pct_of_limit: "cpu_pct",
  memory_pct_of_limit: "mem_pct",
  cpu_throttled_ratio: "throttled_ratio",
  event_loop_p99_ms: "event_loop_p99",
};
const EVENT_SERIES: Partial<Record<AlertMetric, InstanceEventKind[]>> = {
  restarts: ["restart", "oom", "suspected_oom"],
  oom_kills: ["oom_kill"],
};
const AI_SERIES = new Set<AlertMetric>(["ai_spend_usd", "ai_error_rate", "ai_ttft_p95"]);
/** The log metrics (ADR 0025) read the logs timeline at or above their level. */
const LOG_SERIES: Partial<Record<AlertMetric, "error" | "warning">> = { log_errors: "error", log_warnings: "warning" };

/** The series the preview reads `metric` from; null for p50, p75, Apdex, unique consumers, GC pause and AI calls per request, which have none. */
export function previewSource(metric: AlertMetric): PreviewSource | null {
  if (hasSeries(metric)) return { kind: "traffic" };
  const resource = RESOURCE_SERIES[metric];
  if (resource) return { kind: "resource", metric: resource };
  const events = EVENT_SERIES[metric];
  if (events) return { kind: "events", events };
  const level = LOG_SERIES[metric];
  if (level) return { kind: "logs", level };
  return AI_SERIES.has(metric) ? { kind: "ai" } : null;
}

/** Whether the preview can chart `metric`. */
export const hasPreview = (metric: AlertMetric): boolean => previewSource(metric) !== null;

const COUNTS = new Set<AlertMetric>(["traffic", "errors", "server_errors", "client_errors", "restarts", "oom_kills", "ai_spend_usd", "log_errors", "log_warnings"]);

/** Whether a count metric is scaled from the bucket to the rule's window. */
export const isScaledCount = (metric: AlertMetric): boolean => COUNTS.has(metric);

/** One bucket of a preview series that is not the traffic series; null is a gap. */
export interface PreviewPoint {
  ts: string;
  value: number | null;
}

/** What the preview loads: the traffic series as the API returns it, or one value per bucket. */
export type PreviewData = { kind: "traffic"; bucket_seconds: number; points: TrafficPoint[] } | { kind: "values"; bucket_seconds: number; points: PreviewPoint[] };

/** A resources series as preview points; a bucket without heartbeats stays a gap. */
export const resourcePoints = (points: readonly ResourcePoint[]): PreviewPoint[] => points.map((p) => ({ ts: p.t, value: p.avg }));

/** Instance events of `kinds` counted per `bucketSeconds` bucket from `from` (inclusive) to `to` (exclusive). */
export function eventBuckets(events: readonly InstanceEvent[], kinds: readonly InstanceEventKind[], from: string, to: string, bucketSeconds: number): PreviewPoint[] {
  const start = Date.parse(from);
  const end = Date.parse(to);
  const width = bucketSeconds * 1000;
  if (!(end > start) || !(width > 0)) return [];
  const counts = new Array<number>(Math.ceil((end - start) / width)).fill(0);
  for (const e of events) {
    const k = Math.floor((Date.parse(e.at) - start) / width);
    if (kinds.includes(e.kind) && k >= 0 && k < counts.length) counts[k]++;
  }
  return counts.map((value, k) => ({ ts: new Date(start + k * width).toISOString(), value }));
}

/** The part of `GET /ai/overview` an AI metric reads. */
export type AiOverviewValues = Pick<AiOverview, "totals" | "errors" | "ttft_p95_ms">;

/** An AI metric over one overview window; null when the window has no calls to say it (spend is a real 0). */
export function aiValue(metric: AlertMetric, o: AiOverviewValues): number | null {
  switch (metric) {
    case "ai_spend_usd":
      return o.totals.cost_nusd / 1e9;
    case "ai_error_rate":
      return o.totals.calls > 0 ? o.errors / o.totals.calls : null;
    case "ai_ttft_p95":
      return o.ttft_p95_ms;
    default:
      return null;
  }
}

/**
 * The metric per bucket, oldest first, comparable with the rule's threshold: the traffic series
 * as `previewValues` reads it; any other series as it came, with counts scaled from the bucket to
 * the rule's window. Empty when the metric has no series.
 */
export function previewSeries(metric: AlertMetric, data: PreviewData, windowSeconds: number): PreviewPoint[] {
  if (data.kind === "traffic") {
    const values = previewValues(metric, data.points, data.bucket_seconds, windowSeconds);
    return values.map((value, i) => ({ ts: data.points[i].ts, value }));
  }
  const scale = COUNTS.has(metric) && data.bucket_seconds > 0 ? windowSeconds / data.bucket_seconds : 1;
  return data.points.map((p) => ({ ts: p.ts, value: p.value === null ? null : p.value * scale }));
}

/**
 * The metric per bucket, oldest first, as the incident chart reads it (`metricValues`, #980):
 * counts scaled from the bucket to the rule's window, so `errors > 10` over 5 minutes reads against
 * a 30 minute bucket as its average 5 minutes. A rate or p95 is null in a bucket without requests,
 * so an empty bucket never breaches.
 */
export function previewValues(metric: AlertMetric, points: readonly TrafficPoint[], bucketSeconds: number, windowSeconds: number): (number | null)[] {
  const values = metricValues(metric, points, bucketSeconds, windowSeconds);
  if (!values) return [];
  return values.map((v, i) => (!COUNTS.has(metric) && points[i].requests <= 0 ? null : v));
}

/** Whether `value` breaches `condition` against `threshold`. */
export function breaches(condition: AlertCondition, value: number, threshold: number): boolean {
  switch (condition) {
    case "gt":
      return value > threshold;
    case "gte":
      return value >= threshold;
    case "lt":
      return value < threshold;
    case "lte":
      return value <= threshold;
  }
}

/** Which buckets breach; a bucket without a value never does. */
export function breachedBuckets(values: readonly (number | null)[], condition: AlertCondition, threshold: number): boolean[] {
  return values.map((v) => v !== null && breaches(condition, v, threshold));
}

/** How many times the rule would have breached: each run of breaching buckets counts once. */
export function breachCount(flags: readonly boolean[]): number {
  let n = 0;
  flags.forEach((f, i) => {
    if (f && !flags[i - 1]) n++;
  });
  return n;
}

/** `Would have breached 3 times in the last 24 hours`, or that it would not have. */
export function breachText(n: number): string {
  if (n <= 0) return "Would not have breached in the last 24 hours";
  return `Would have breached ${n === 1 ? "once" : `${n} times`} in the last 24 hours`;
}

/** Edit distance between two strings (Levenshtein). */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** The known environment closest to `env` (ignoring case); ties go to production, then the list order. */
export function closestEnvironment(env: string, known: readonly string[]): string | null {
  const e = env.trim().toLowerCase();
  let best: string | null = null;
  let bestD = Infinity;
  for (const k of [...known].sort((a, b) => Number(b === "production") - Number(a === "production"))) {
    const d = distance(e, k.toLowerCase());
    if (d < bestD) {
      best = k;
      bestD = d;
    }
  }
  return best;
}

/**
 * The non-blocking warning for an environment no traffic was seen from (#982): `No traffic seen
 * from prodution; did you mean production?`. Null when it is blank or known, or nothing is known.
 */
export function environmentWarning(env: string, known: readonly string[]): string | null {
  const e = env.trim();
  if (e === "" || known.length === 0 || known.includes(e)) return null;
  const guess = closestEnvironment(e, known);
  return `No traffic seen from ${e}; did you mean ${guess}?`;
}
