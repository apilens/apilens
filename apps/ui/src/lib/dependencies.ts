import type { DependencyFilterQuery, DependencyRow, DependencyTime } from "./identity";

// Pure helpers of the Dependencies tab's time breakdown and dependency detail (ADR 0012, P4 and P6).

/** The parts a request's time is drawn in, from the baseline up. */
export type TimePart = "app" | "db" | "http" | "other" | "ai";

export const TIME_PARTS: readonly { key: TimePart; label: string; className: string }[] = [
  { key: "app", label: "App code", className: "tc-fill-app" },
  { key: "db", label: "Database", className: "tc-fill-db" },
  { key: "http", label: "Outbound HTTP", className: "tc-fill-http" },
  { key: "other", label: "Other", className: "tc-fill-other" },
  { key: "ai", label: "AI calls", className: "tc-fill-ai" },
];

/** One bucket (or the window) as the parts' milliseconds: cache, queue and other dependencies are one part. */
export function timeParts(t: Pick<DependencyTime, "app_ms" | "db_ms" | "http_ms" | "cache_ms" | "queue_ms" | "other_ms" | "ai_ms">): Record<TimePart, number> {
  return { app: t.app_ms, db: t.db_ms, http: t.http_ms, other: t.cache_ms + t.queue_ms + t.other_ms, ai: t.ai_ms };
}

/** Whether anything but app code was counted: without it there is no breakdown to draw, only a total. */
export function hasBreakdown(t: DependencyTime | null | undefined): t is DependencyTime {
  if (!t || t.requests <= 0 || t.request_ms <= 0) return false;
  const p = timeParts(t);
  return p.db + p.http + p.other + p.ai > 0;
}

/** The parts with time in the window; app code, database and outbound HTTP always, the rest only when they have any. */
export function shownParts(t: DependencyTime): TimePart[] {
  const p = timeParts(t);
  return TIME_PARTS.map((x) => x.key).filter((k) => k === "app" || k === "db" || k === "http" || p[k] > 0);
}

/**
 * Each shown part's time and its share of the window's response time. Calls that run in parallel
 * can sum past the response time, so the shares can add to more than 1.
 */
export function timeShares(t: DependencyTime): { key: TimePart; label: string; className: string; ms: number; share: number | null }[] {
  const p = timeParts(t);
  const shown = new Set(shownParts(t));
  return TIME_PARTS.filter((x) => shown.has(x.key)).map((x) => ({ ...x, ms: p[x.key], share: t.request_ms > 0 ? p[x.key] / t.request_ms : null }));
}

/** The share of calls that failed (0 to 1); null without calls, which is not a 0% failure rate. */
export function failureShare(calls: number, errors: number): number | null {
  if (!Number.isFinite(calls) || calls <= 0) return null;
  return Math.min(1, Math.max(0, errors) / calls);
}

/** Mean time per request, in ms; null without requests. */
export function perRequestMs(ms: number, requests: number): number | null {
  if (!Number.isFinite(requests) || requests <= 0) return null;
  return ms / requests;
}

/** An open dependency as the detail reads take it: its target exactly, every operation when it has none. */
export function depFilter(d: Pick<DependencyRow, "kind" | "system" | "target" | "operation">): DependencyFilterQuery & { kind: DependencyRow["kind"] } {
  return { kind: d.kind, system: d.system, target: d.target, has_target: true, ...(d.operation ? { operation: d.operation } : {}) };
}

/** One bucket of a dependency's own chart: calls that succeeded and failed, and their time. */
export function callRow(p: { ts: string; calls: number; errors: number; total_ms: number }): { ts: string; ok: number; failed: number; total_ms: number } {
  const failed = Math.min(Math.max(0, p.errors), p.calls);
  return { ts: p.ts, ok: Math.max(0, p.calls - failed), failed, total_ms: p.total_ms };
}
