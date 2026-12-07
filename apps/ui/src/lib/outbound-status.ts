import type { DependencyStatusCodes } from "./identity";

// Pure helpers of the open dependency's status split (ADR 0012, P6.3): the stored calls to an
// outbound HTTP dependency by the status class the remote answered with. Spans are kept for
// sampled, failed and slow requests only, so these are shares of what is stored, never a rate of
// every call. Unit-tested in outbound-status.test.ts.

export type StatusPart = "success" | "redirects" | "client_errors" | "server_errors" | "no_status";

export const STATUS_PARTS: readonly { key: StatusPart; label: string; className: string }[] = [
  { key: "success", label: "2xx", className: "os-fill-2xx" },
  { key: "redirects", label: "3xx", className: "os-fill-3xx" },
  { key: "client_errors", label: "4xx", className: "os-fill-4xx" },
  { key: "server_errors", label: "5xx", className: "os-fill-5xx" },
  { key: "no_status", label: "No response", className: "os-fill-none" },
];

/** The note under the split: why it is not a rate. */
export const STORED_STATUS_NOTE =
  "Counted from stored traces only, which are kept for sampled, failed and slow requests, so failures are over-represented. The exact failure rate of every call is in the chart above.";

export interface StatusShare {
  key: StatusPart;
  label: string;
  className: string;
  calls: number;
  /** Its share of the stored calls, 0 to 1. */
  share: number;
}

/** The classes with stored calls, in order, each with its share of the stored calls; empty when nothing is stored. */
export function statusShares(s: Pick<DependencyStatusCodes, "stored_calls" | StatusPart>): StatusShare[] {
  const total = Number.isFinite(s.stored_calls) && s.stored_calls > 0 ? s.stored_calls : 0;
  if (total === 0) return [];
  return STATUS_PARTS.map((p) => {
    const calls = Math.max(0, Number(s[p.key]) || 0);
    return { ...p, calls, share: Math.min(1, calls / total) };
  }).filter((p) => p.calls > 0);
}

/** Whether any stored call carries an HTTP status: without one there is no split to show, only failures. */
export const hasStatuses = (s: Pick<DependencyStatusCodes, "stored_calls" | "no_status">) => s.stored_calls > 0 && s.no_status < s.stored_calls;
