// The trace page's reads on the dashboard server, shared by the page and its route handlers: the
// summary, which tells whether the rest of the trace is whole, and the start time a handler takes.
// Client components import only the answer types, with `import type`.
import "server-only";
import { InputError, ROUTE_ERROR_CODES } from "./auth-routes";
import { type IdentityClient, type LightTrace, type LogDetail, type TraceMatches, type TraceSpan, type TraceSummary, identity, isApiError } from "./identity";
import { type ServerSession, isSessionExpired } from "./server-session";
import { isSpanId, isTraceId, isTraceStart } from "./trace";
import { logReadFailure } from "./traces-read";

// Answers of the route handlers; a failure is `{ ok: false, code, next? }`, and 404 is "not stored".
export type TraceSummaryAnswer = { ok: true; summary: TraceSummary };
export type LightTraceAnswer = { ok: true; trace: LightTrace };
export type TraceSpanAnswer = { ok: true; span: TraceSpan };
export type TraceMatchesAnswer = { ok: true; matches: TraceMatches };
export type TraceLogAnswer = { ok: true; log: LogDetail };

/** How long the summary of every stored day may take before the one near the start time is read. */
export const WHOLE_SUMMARY_MS = 3000;

type Session = Pick<ServerSession, "call">;
type Client = Pick<IdentityClient, "traceSummary">;

export const isMissing = (err: unknown): boolean => isApiError(err) && err.status === 404;

/**
 * The summary of a trace. With a start time it is still read without one first: only the real
 * counts of every stored day show whether the spans read near that time are all there are. When
 * that fails or takes too long, the days near the start time are read, and `range_limited` says so.
 */
export async function readSummary(session: Session, project: string, traceId: string, start: string, client: Client = identity()): Promise<TraceSummary> {
  if (!start) return session.call((o) => client.traceSummary(project, traceId, undefined, o));
  try {
    return await session.call((o) => client.traceSummary(project, traceId, undefined, { ...o, signal: AbortSignal.timeout(WHOLE_SUMMARY_MS) }));
  } catch (err) {
    // Nothing is stored on any day, or the session is over: another read changes neither.
    if (isMissing(err) || isSessionExpired(err)) throw err;
    logReadFailure("trace/summary-whole", err);
    return session.call((o) => client.traceSummary(project, traceId, start, o));
  }
}

/** Refuses a malformed trace or span id as the API answers an unknown one. */
export function checkTraceIds(traceId: string, spanId?: string): void {
  if (!isTraceId(traceId) || (spanId !== undefined && !isSpanId(spanId))) throw new InputError(404, "not_found", "trace not found");
}

/** The `start` of a handler's query; "" when it is absent. */
export function startParam(params: URLSearchParams): string {
  const start = params.get("start") ?? "";
  if (start && !isTraceStart(start)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid start");
  return start;
}

/** Logs a failed read of one trace; a trace that is not stored is an answer, not a failure. */
export function logTraceFailure(read: string, err: unknown): void {
  if (!isMissing(err)) logReadFailure(read, err);
}
