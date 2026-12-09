// The browser app's Web vitals page (ADR 0019). Pure helpers (URL state, labels, formats),
// unit-tested in rum.test.ts.
import type { QueryRange, RumVitalRating } from "./identity";
import { projectHref } from "./routes";

export const RUM_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
export const RUM_RANGE_LABEL: Record<QueryRange, string> = { "1h": "hour", "6h": "6 hours", "24h": "24 hours", "7d": "7 days" };
export const DEFAULT_RUM_RANGE: QueryRange = "24h";

export interface RumQuery {
  range: QueryRange;
  env: string;
}

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Reads the URL's state; anything unknown falls back to the default. */
export function parseRumQuery(raw: Raw): RumQuery {
  const range = one(raw.range);
  return { range: (RUM_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_RUM_RANGE, env: one(raw.env).slice(0, 64) };
}

/** The Web vitals page with `change` applied to `q`. */
export function rumHref(project: string, q: RumQuery, change: Partial<RumQuery> = {}): string {
  const merged = { ...q, ...change };
  const p = new URLSearchParams();
  if (merged.range !== DEFAULT_RUM_RANGE) p.set("range", merged.range);
  if (merged.env) p.set("env", merged.env);
  const s = p.toString();
  return `${projectHref(project, "rum")}${s ? `?${s}` : ""}`;
}

export type RumVitalKey = "lcp" | "inp" | "cls" | "fcp" | "ttfb";

/** The vitals as columns, the three Core Web Vitals first; `name` is what the column's hint spells out. */
export const RUM_VITALS: readonly { key: RumVitalKey; label: string; name: string }[] = [
  { key: "lcp", label: "LCP", name: "Largest Contentful Paint: when the main content showed" },
  { key: "inp", label: "INP", name: "Interaction to Next Paint: how long the page took to react to a click, tap or key" },
  { key: "cls", label: "CLS", name: "Cumulative Layout Shift: how much the page moved while it loaded" },
  { key: "fcp", label: "FCP", name: "First Contentful Paint: when anything first showed" },
  { key: "ttfb", label: "TTFB", name: "Time to First Byte: how long the server took to start answering" },
];

export const RUM_RATING_LABEL: Record<RumVitalRating, string> = { good: "Good", needs_improvement: "Needs improvement", poor: "Poor" };

/** A vital's 75th percentile as people read it: `84 ms`, `1.83 s`; CLS is a score, `0.175`. */
export function formatVital(key: RumVitalKey, value: number): string {
  if (key === "cls") return String(Math.round(value * 1000) / 1000);
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(2)} s`;
}

/** The hint of one vital cell: its rating and what the number is computed from. */
export function vitalHint(rating: RumVitalRating, samples: number): string {
  return `${RUM_RATING_LABEL[rating]} · 75th percentile of ${samples.toLocaleString("en-US")} page ${samples === 1 ? "view" : "views"}`;
}
