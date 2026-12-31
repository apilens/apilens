// What the trace page's panel says beyond a span's own data: where a span link leads, which span
// above holds the exception, and the facts of a log. Pure, unit-tested in
// span-details-rules.test.ts. No React and no server imports.
import { parseException } from "./stack-trace";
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

/** What the exception view gets as an error log's payload: its stack trace, else its message. */
export const errorPayload = ({ log, attributes, payload }: Pick<LogDetail, "log" | "attributes" | "payload">): string =>
  payload.trim() || attributes?.["exception.stacktrace"]?.trim() || log.message;

/**
 * What an error log says that the exception view does not: the words written with the exception
 * (SDKs keep them as `log.message`), and its message where the view shows another or only its start
 * (an attribute holds 512 characters). "" when all of it is there. Of a stack trace the view shows
 * the first line and the frames, so words found elsewhere in it do not count as shown.
 */
export function errorWords(detail: Pick<LogDetail, "log" | "attributes" | "payload">): string {
  const { log, attributes } = detail;
  const payload = errorPayload(detail);
  const parsed = parseException(payload);
  const raised = parsed.blocks[0];
  const type = attributes?.["exception.type"]?.trim() || raised?.type || "";
  const message = attributes?.["exception.message"]?.trim() || raised?.message || "";
  // Line breaks and spaces may differ: the view trims what it shows.
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  const view = [type, message, `${type}: ${message}`].map(flat);
  const shown = (words: string) => view.includes(flat(words)) || (parsed.format === "raw" && flat(payload).startsWith(flat(words)));
  const said = [attributes?.["log.message"] ?? "", log.message].map((words) => words.trim());
  return [...new Set(said)].filter((words) => words && !shown(words)).join("\n");
}

/** The attributes of an error log that neither the exception view nor `errorWords` shows. */
export function otherAttributes({ attributes, payload }: Pick<LogDetail, "attributes" | "payload">): Record<string, string> {
  const shown = new Set(["log.message", "exception.type", "exception.message", "exception.mechanism", attributes?.["exception.handled"] === undefined ? "exception.escaped" : "exception.handled"]);
  if (!payload.trim()) shown.add("exception.stacktrace");
  return Object.fromEntries(Object.entries(attributes ?? {}).filter(([key]) => !shown.has(key)));
}

/** Why a log of the list stands under no span. */
export const looseReason = (log: Pick<LightLog, "span_id">): string =>
  log.span_id ? "The span this log was written in isn’t among the spans shown." : "This log wasn’t written in a span.";
