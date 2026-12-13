import type { DependencyStatusCodes } from "./identity";

// Pure helpers of the open dependency's status split (ADR 0012, P6.3): the stored calls to an
// outbound HTTP dependency by the status class the remote answered with. Spans are kept for
// sampled, failed and slow requests only, and each is weighed by the calls it stands for (ADR
// 0018), so the classes are estimates and their shares are of the estimated calls, never an exact
// rate of every call. Unit-tested in outbound-status.test.ts.

export type StatusPart = "success" | "redirects" | "client_errors" | "server_errors" | "no_status";

export const STATUS_PARTS: readonly { key: StatusPart; label: string; className: string }[] = [
  { key: "success", label: "2xx", className: "os-fill-2xx" },
  { key: "redirects", label: "3xx", className: "os-fill-3xx" },
  { key: "client_errors", label: "4xx", className: "os-fill-4xx" },
  { key: "server_errors", label: "5xx", className: "os-fill-5xx" },
  { key: "no_status", label: "No response", className: "os-fill-none" },
];

/** The note under the split when it counts stored calls as they are (every weight is 1): why it is not a rate. */
export const STORED_STATUS_NOTE =
  "Counted from stored traces only, which are kept for sampled, failed and slow requests, so failures are over-represented. The exact failure rate of every call is in the chart above.";

/** The note under the split when it is an estimate (ADR 0018). */
export const ESTIMATED_STATUS_NOTE =
  "An estimate: each stored call counts as the number of calls it stands for, so the failed and slow requests that are always kept do not skew the split. The exact failure rate of every call is in the chart above.";

export interface StatusShare {
  key: StatusPart;
  label: string;
  className: string;
  /** Estimated calls of the class: stored calls, each weighed by the calls it stands for. */
  calls: number;
  /** Its share of the estimated calls, 0 to 1. */
  share: number;
}

/**
 * The classes with calls, in order, each with its share of the estimated calls; empty when nothing
 * is stored. The classes are weighted estimates, so they are divided by `estimated_calls`, which
 * they add up to; over the raw `stored_calls` a share would pass 100% whenever a span stands for
 * more than one call.
 */
export function statusShares(s: Pick<DependencyStatusCodes, "estimated_calls" | StatusPart>): StatusShare[] {
  const total = Number.isFinite(s.estimated_calls) && s.estimated_calls > 0 ? s.estimated_calls : 0;
  if (total === 0) return [];
  return STATUS_PARTS.map((p) => {
    const calls = Math.max(0, Number(s[p.key]) || 0);
    return { ...p, calls, share: Math.min(1, calls / total) };
  }).filter((p) => p.calls > 0);
}

/** Whether any call carries an HTTP status: without one there is no split to show, only failures. */
export const hasStatuses = (s: Pick<DependencyStatusCodes, "estimated_calls" | "no_status">) => s.estimated_calls > 0 && s.no_status < s.estimated_calls;

/** Whether the split is an estimate: some stored call stands for more than itself. An older server that does not say reads as exact. */
export const isEstimatedSplit = (s: Pick<DependencyStatusCodes, "reliability">) => s.reliability === "high" || s.reliability === "low";

/** What the split is built on, for its heading: `An estimate from 42 stored calls`, or `42 stored calls` when exact. */
export function splitBasis(s: Pick<DependencyStatusCodes, "stored_calls" | "reliability">): string {
  const n = Number.isFinite(s.stored_calls) && s.stored_calls > 0 ? Math.round(s.stored_calls) : 0;
  const stored = `${n.toLocaleString("en-US")} stored ${n === 1 ? "call" : "calls"}`;
  return isEstimatedSplit(s) ? `An estimate from ${stored}` : stored;
}
