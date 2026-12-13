import type { DependencyLatency, DependencyLatencyRow, DependencyRow, EstimateReliability } from "./identity";
import { depKey } from "./traces";

// Pure helpers of the estimates over stored spans (ADR 0018): the reliability marker beside an
// estimated number, its tooltip, and the join of the per-call latency onto the exact dependency
// rows. Spans are kept for sampled, failed and slow requests, each weighed by the calls it stands
// for, so these numbers are estimates and say so. Unit-tested in estimates.test.ts.

/** What an estimate carries beside its number. */
export interface Estimated {
  samples: number;
  margin: number;
  reliability: EstimateReliability;
}

/** The marker beside an estimated number: none for an exact one, quiet for a reliable one, plain words for a weak one. */
export function reliabilityLabel(r: EstimateReliability | null | undefined): "" | "est." | "low confidence" {
  if (r === "high") return "est.";
  if (r === "low") return "low confidence";
  return "";
}

/** A count or a margin as a whole number with thousands separators; 0 for nonsense. */
export function formatEstimate(n: number): string {
  return Number.isFinite(n) && n > 0 ? Math.round(n).toLocaleString("en-US") : "0";
}

/** The marker's tooltip: `Estimated from 42 stored spans, ± 59 calls`. */
export function estimateTitle(e: Pick<Estimated, "samples" | "margin">): string {
  return `Estimated from ${formatEstimate(e.samples)} stored ${Math.round(e.samples) === 1 ? "span" : "spans"}, ± ${formatEstimate(e.margin)} calls`;
}

/** An estimated count with its margin: `105 ± 59`; the count alone when it is exact or the margin rounds to nothing. */
export function estimateText(estimate: number, e: Pick<Estimated, "margin" | "reliability">): string {
  const count = formatEstimate(estimate);
  if (e.reliability === "exact" || !Number.isFinite(e.margin) || Math.round(e.margin) <= 0) return count;
  return `${count} ± ${formatEstimate(e.margin)}`;
}

/** The per-call latency of each dependency that has stored spans, by its key. Empty when the read failed. */
export function latencyByDep(latency: Pick<DependencyLatency, "dependencies"> | null | undefined): Map<string, DependencyLatencyRow> {
  const out = new Map<string, DependencyLatencyRow>();
  for (const l of latency?.dependencies ?? []) {
    if (l.samples > 0) out.set(depKey(l), l);
  }
  return out;
}

/**
 * The exact dependency rows, each with its per-call latency: joined on kind, system, target and
 * operation. `latency` is null for a dependency without a stored span (or when the latency read
 * failed), which the table shows as a dash, never as 0.
 */
export function joinLatency<D extends Pick<DependencyRow, "kind" | "system" | "target" | "operation">>(
  deps: readonly D[],
  latency: Pick<DependencyLatency, "dependencies"> | null | undefined,
): { dep: D; latency: DependencyLatencyRow | null }[] {
  const by = latencyByDep(latency);
  return deps.map((dep) => ({ dep, latency: by.get(depKey(dep)) ?? null }));
}
