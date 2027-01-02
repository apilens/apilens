// The Traces page's reads on the dashboard server, shared by the page and its route handlers: the
// list with its "is anything stored?" check, the log line of a failed read, and a read for a page
// that is already streaming (also the Dependencies page's). Client components import only the answer
// types, with `import type`.
import "server-only";
import { type IdentityClient, type SpanAttributes, type SpanSearchRow, type TraceRow, type SpanList, type SpanTimeline, type TraceShape, type TraceTimeline, identity, isApiError } from "./identity";
import { type ServerSession, isSessionExpired } from "./server-session";
import { type EndpointOption, type TracesQuery, hasFilters, listParams } from "./traces";

export interface TraceListPage {
  traces: TraceRow[];
  total: number;
  /** "" on the last page. */
  next_cursor: string;
  /** False only when a read showed that the last 7 days are empty; older traces may still be kept. */
  stored: boolean;
}

// Answers of the route handlers; a failure is `{ ok: false, code, next? }`.
export type TraceListAnswer = { ok: true } & TraceListPage;
export type TimelineAnswer = { ok: true; timeline: TraceTimeline };
export type SpanAttributesAnswer = { ok: true; attributes: SpanAttributes };
export type ShapesAnswer = { ok: true; traces: TraceShape[] };
export type SpanListAnswer = { ok: true } & SpanList;
export type SpanTimelineAnswer = { ok: true; timeline: SpanTimeline };
export type SpanSearchAnswer = { ok: true; traces: SpanSearchRow[]; more: boolean };
/** `capped`: the API gave its most, so less busy endpoints may be missing. */
export type EndpointsAnswer = { ok: true; endpoints: EndpointOption[]; capped: boolean };

/** How long the check may take: it costs as much as a full 7-day list. */
export const STORED_CHECK_MS = 3000;

type Session = Pick<ServerSession, "call">;
type Client = Pick<IdentityClient, "traces">;

/**
 * One page of the trace list. When the first page is empty and nothing narrows it, one more read
 * asks whether the project stored any trace in the last 7 days, in any environment. `stored` is
 * false only when a read showed that it did not: with a filter set, or a check that failed or took
 * too long, it stays true. Traces are kept for longer than the 7 days a read covers, so false does
 * not mean that none was ever sent.
 */
export async function readTraces(session: Session, project: string, q: TracesQuery, cursor = "", client: Client = identity()): Promise<TraceListPage> {
  const page = await session.call((o) => client.traces(project, { ...listParams(q), ...(cursor ? { cursor } : {}) }, o));
  const out: TraceListPage = { traces: page.traces ?? [], total: page.total, next_cursor: page.next_cursor ?? "", stored: true };
  if (out.traces.length > 0 || cursor || hasFilters(q)) return out;
  // The list itself already covered the last 7 days of every environment.
  if (q.range === "7d" && !q.from && !q.env) return { ...out, stored: false };
  try {
    const any = await session.call((o) => client.traces(project, { range: "7d", limit: 1 }, { ...o, signal: AbortSignal.timeout(STORED_CHECK_MS) }));
    return { ...out, stored: (any.traces ?? []).length > 0 };
  } catch (err) {
    // The session is over whichever read finds out.
    if (isSessionExpired(err)) throw err;
    logReadFailure("traces/stored", err);
    return out;
  }
}

/**
 * One log line for a trace read the API refused or did not answer: which read, its status, code and
 * request id. Never the parameters, which hold customers' paths, consumers and search text. Other
 * errors are not the read's own (an expired session, bad input) or are logged by `fromError`.
 */
export function logReadFailure(read: string, err: unknown): void {
  if (!isApiError(err)) return;
  console.error(`trace read failed: ${read} status=${err.status} code=${err.code} request_id=${err.requestId ?? "-"}`);
}

/**
 * A page's read, for a page that is already streaming: null when the API could not give it,
 * undefined when the session ended since the page's own check. Nothing can redirect any more; the
 * browser then asks a route handler, which renews the session or leads to sign-in. `name` puts a
 * failure in the log.
 */
export async function streamedRead<T>(read: () => Promise<T>, name?: string): Promise<T | null | undefined> {
  try {
    return await read();
  } catch (err) {
    if (isSessionExpired(err)) return undefined;
    if (!isApiError(err)) throw err;
    if (name) logReadFailure(name, err);
    return null;
  }
}
