// The browser app's pages (ADR 0019, ADR 0020): the time ranges and URL state they share, and the
// Real users overview's vitals: thresholds, ratings and formats. Pure; unit-tested in rum.test.ts.
import type { QueryRange, RumVitals } from "./identity";
import { projectHref } from "./routes";
import { formatLatency } from "./traffic";

export const RUM_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
export const RUM_RANGE_LABEL: Record<QueryRange, string> = { "1h": "hour", "6h": "6 hours", "24h": "24 hours", "7d": "7 days" };
export const DEFAULT_RUM_RANGE: QueryRange = "24h";

export interface RumQuery {
  range: QueryRange;
  env: string;
}

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** The overview's URL state: a range and an environment, with defaults for anything unknown. */
export function parseRumQuery(raw: Raw): RumQuery {
  const range = one(raw.range);
  return {
    range: (RUM_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_RUM_RANGE,
    env: one(raw.env).slice(0, 64),
  };
}

/** The Real users overview (`/project/<project>/rum`) with `change` applied to `q`; defaults are left out. */
export function rumHref(project: string, q: Partial<RumQuery> = {}, change: Partial<RumQuery> = {}): string {
  const next = { range: DEFAULT_RUM_RANGE, env: "", ...q, ...change };
  const p = new URLSearchParams();
  if (next.range !== DEFAULT_RUM_RANGE) p.set("range", next.range);
  if (next.env) p.set("env", next.env);
  const s = p.toString();
  return `${projectHref(project, "rum")}${s ? `?${s}` : ""}`;
}

export type VitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
/** How a value reads against the web-vitals thresholds: good, needs improvement, or poor. */
export type Rating = "good" | "needs-improvement" | "poor";

export interface Vital {
  name: VitalName;
  key: keyof RumVitals;
  /** What the vital measures, for a title. */
  title: string;
  /** At or under it the vital is good; over `poor` it is poor (web-vitals, ADR 0019). */
  good: number;
  poor: number;
}

/** The Core Web Vitals in score order, LCP, INP and CLS (the core three) first. */
export const VITALS: readonly Vital[] = [
  { name: "LCP", key: "lcp_ms", title: "Largest Contentful Paint", good: 2500, poor: 4000 },
  { name: "INP", key: "inp_ms", title: "Interaction to Next Paint", good: 200, poor: 500 },
  { name: "CLS", key: "cls", title: "Cumulative Layout Shift", good: 0.1, poor: 0.25 },
  { name: "FCP", key: "fcp_ms", title: "First Contentful Paint", good: 1800, poor: 3000 },
  { name: "TTFB", key: "ttfb_ms", title: "Time to First Byte", good: 800, poor: 1800 },
];

const vital = (name: VitalName): Vital => VITALS.find((v) => v.name === name) as Vital;

/** How a p75 reads against its vital's thresholds. */
export function vitalRating(name: VitalName, value: number): Rating {
  const v = vital(name);
  if (value <= v.good) return "good";
  return value <= v.poor ? "needs-improvement" : "poor";
}

/** A p75 as the overview writes it: `0.08` for CLS, `180 ms` or `2.43 s` for the rest; `–` when absent. */
export function formatVital(name: VitalName, value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "–";
  if (name === "CLS") return Math.max(0, value).toFixed(2);
  return formatLatency(value);
}

/** How a 0 to 100 score reads: 90 and up good, 50 and up needs improvement, else poor. */
export function scoreRating(score: number): Rating {
  if (score >= 90) return "good";
  return score >= 50 ? "needs-improvement" : "poor";
}

/** The words for a rating, for a title or a screen reader. */
export const RATING_LABEL: Record<Rating, string> = { good: "Good", "needs-improvement": "Needs improvement", poor: "Poor" };

/** The class that colours a value: none when it is good (only what needs work takes colour). */
export function ratingTone(rating: Rating): string | undefined {
  if (rating === "poor") return "ro-poor";
  return rating === "needs-improvement" ? "ro-warn" : undefined;
}
