// What the trace page's panel says beyond a span's own data: where a span link leads, which span
// above holds the exception, and the facts of a log. Pure, unit-tested in
// span-details-rules.test.ts. No React and no server imports.
import type { LightLog, LogDetail, TraceSpanLink } from "./identity";
import { formatExact } from "./request-detail";
import { type TraceTree, type TreeNode, isFailed } from "./trace-tree";

/** The loaded spans of the tree, which know their parents. */
export type LoadedSpans = Pick<TraceTree, "spans">;

/** Where a span link leads. */
export type LinkTarget =
  | { to: "span"; spanId: string; name: string }
  | { to: "not-shown"; spanId: string }
  | { to: "trace"; traceId: string; spanId: string };

/** Where `link` leads from a page that shows `traceId`. */
export function linkTarget(link: TraceSpanLink, traceId: string, tree: LoadedSpans): LinkTarget {
  if (link.trace_id !== traceId) return { to: "trace", traceId: link.trace_id, spanId: link.span_id };
  const loaded = tree.spans.get(link.span_id);
  return loaded ? { to: "span", spanId: link.span_id, name: loaded.span.name } : { to: "not-shown", spanId: link.span_id };
}

/**
 * For a failed span without an exception: the nearest of its parents that has one. An SDK stores
 * the exception on the span of the request or job, and does not say which call raised it, so it is
 * only pointed to.
 */
export function exceptionAbove(tree: LoadedSpans, spanId: string): { id: string; name: string } | null {
  const from = tree.spans.get(spanId);
  if (!from || !isFailed(from.span) || from.span.has_exception) return null;
  let n: TreeNode | null = from.parent;
  while (n && !(n.type === "span" && n.span.has_exception)) n = n.parent;
  return n?.type === "span" ? { id: n.span.span_id, name: n.span.name } : null;
}

export type LogFact = "Time" | "Logger" | "Code" | "Release";

/** When a log was written, by what, where in the code, and in which release; what is not known is left out. */
export function logFacts({ log, code, release }: Pick<LogDetail, "log" | "code" | "release">, tz: string): [label: LogFact, value: string][] {
  const file = code?.file ? (code.line > 0 ? `${code.file}:${code.line}` : code.file) : "";
  const all: [label: LogFact, value: string][] = [
    ["Time", formatExact(log.timestamp, tz)],
    ["Logger", log.logger_name],
    ["Code", [file, code?.function].filter(Boolean).join(" in ")],
    ["Release", release],
  ];
  return all.filter(([, value]) => value !== "");
}

/**
 * What an error log says that the exception view does not: the words written with the exception
 * (SDKs keep them as `log.message`), or a message its payload replaces. "" when it is all there.
 */
export function errorWords({ log, attributes, payload }: Pick<LogDetail, "log" | "attributes" | "payload">): string {
  const words = (attributes?.["log.message"] || log.message).trim();
  const type = attributes?.["exception.type"] ?? "";
  const message = attributes?.["exception.message"] ?? "";
  const shown = [`${type}: ${message}`, message, payload || attributes?.["exception.stacktrace"] || log.message];
  return shown.some((text) => text.includes(words)) ? "" : words;
}

/** The attributes of an error log that neither the exception view nor `errorWords` shows. */
export const otherAttributes = (attributes: Record<string, string> | null): Record<string, string> =>
  Object.fromEntries(Object.entries(attributes ?? {}).filter(([key]) => key !== "log.message" && !key.startsWith("exception.")));

/** Why a log of the list stands under no span. */
export const looseReason = (log: Pick<LightLog, "span_id">): string =>
  log.span_id ? "The span this log was written in isn’t among the spans shown." : "This log wasn’t written in a span.";
