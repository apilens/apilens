// The details of one span: its exceptions, which are stored in two ways, and what to say on a span
// whose exception stands elsewhere. Pure, unit-tested in trace-span.test.ts.
import type { LightLog, TraceSpan, TraceSpanEvent } from "./identity";
import { type ParsedException, type StackFrame, newestFirst } from "./stack-trace";
import { type TraceTree, type TreeNode, instantMs, isFailed } from "./trace-tree";

export interface SpanException {
  source: "log" | "event";
  time: string;
  /** "" when it is not known, or not on its own: an SDK's log message may name both. */
  type: string;
  message: string;
  /** "" for an event. */
  logId: string;
  /** "" until a log is read in full. */
  stack: string;
  /** A log without a matching event: an SDK recorded it on the request's or job's span. */
  onRequest: boolean;
}

/** The event OpenTelemetry records an exception as. */
export const isExceptionEvent = (e: Pick<TraceSpanEvent, "name">): boolean => e.name === "exception";

/** The most of the app's own frames an exception shows. */
const MAX_FRAMES = 5;

/**
 * The exceptions of a span, by time. OpenTelemetry data has each as an event, and mostly as a log
 * too: the two are one exception when they have the same time, to the millisecond. An SDK writes
 * only the log.
 */
export function spanExceptions(span: Pick<TraceSpan, "span_id" | "events">, logs: readonly LightLog[]): SpanException[] {
  const ms = (iso: string) => Math.floor(instantMs(iso));
  const events = (span.events ?? []).filter(isExceptionEvent);
  const raised = logs.filter((l) => l.exception && l.span_id === span.span_id);
  // Each event belongs to one log. Of several at one time, the log's message tells which.
  const left = new Set(events);
  const out = raised.map((l): SpanException => {
    const same = [...left].filter((e) => ms(e.time) === ms(l.timestamp));
    const event =
      same.find((e) => {
        const title = exceptionTitle({ type: e.attributes?.["exception.type"] ?? "", message: e.attributes?.["exception.message"] ?? "" });
        return title === l.message || (l.message_truncated && title.startsWith(l.message));
      }) ?? same[0];
    if (event) left.delete(event);
    const type = event?.attributes?.["exception.type"] ?? "";
    return { source: "log", time: l.timestamp, type, message: event ? (event.attributes?.["exception.message"] ?? "") : l.message, logId: l.id, stack: "", onRequest: !event };
  });
  for (const e of left) {
    const a = e.attributes ?? {};
    out.push({ source: "event", time: e.time, type: a["exception.type"] ?? "", message: a["exception.message"] ?? "", logId: "", stack: a["exception.stacktrace"] ?? "", onRequest: false });
  }
  return out.sort((a, b) => instantMs(a.time) - instantMs(b.time));
}

/** `CardDeclinedError: card_declined`; "Exception" when it has neither. */
export const exceptionTitle = (e: Pick<SpanException, "type" | "message">): string => [e.type, e.message].filter(Boolean).join(": ") || "Exception";

/** The app's own frames of the raised exception, latest call first; with none, the frame that raised it. */
export function shownFrames(parsed: ParsedException): StackFrame[] {
  const latest = newestFirst(parsed.blocks[0]?.frames ?? [], parsed.format).filter((f) => !f.note);
  const own = latest.filter((f) => f.inApp);
  return own.length > 0 ? own.slice(0, MAX_FRAMES) : latest.slice(0, 1);
}

/** Whether a span of the tree has a failed child. */
export const hasFailedChild = (tree: Pick<TraceTree, "spans">, spanId: string): boolean => (tree.spans.get(spanId)?.children ?? []).some((n) => n.type === "span" && isFailed(n.span));

/**
 * For a failed span without an exception: the nearest of its parents that has one. An SDK stores
 * the exception there and does not say which child raised it, so it is only pointed to.
 */
export function exceptionAbove(tree: Pick<TraceTree, "spans">, spanId: string): { id: string; name: string } | null {
  const from = tree.spans.get(spanId);
  if (!from || !isFailed(from.span) || from.span.has_exception) return null;
  let n: TreeNode | null = from.parent;
  while (n && !(n.type === "span" && n.span.has_exception)) n = n.parent;
  return n?.type === "span" ? { id: n.span.span_id, name: n.span.name } : null;
}

/** What to say when a span has an exception that neither its events nor the loaded logs hold; "" otherwise. */
export const lostException = (hasException: boolean, found: readonly SpanException[]): string =>
  hasException && found.length === 0 ? "An exception is stored for this span, but its log is past the first 2,000." : "";
