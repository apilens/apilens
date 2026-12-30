// The waterfall's span panel: what a span is in plain words, and its stored details in the order the
// panel lists them. Reads `GET /traces/{trace_id}/spans/{span_id}` through the page's route handler.
import type { LightSpan, TraceSpan, TraceSpanEvent } from "./identity";

const BY_DEPENDENCY: Record<string, string> = { db: "Database query", cache: "Cache call", http: "HTTP call", queue: "Queue message" };
const BY_KIND: Record<string, string> = { server: "Request", client: "Outgoing call", producer: "Message sent", consumer: "Message received", internal: "Code", db: "Database query", http: "HTTP call" };

/** What a span does, in words: what it calls, else its kind, else code of the app. */
export function spanKindWords(span: Pick<LightSpan, "dep_kind" | "kind">): string {
  return BY_DEPENDENCY[span.dep_kind] ?? BY_KIND[span.kind.toLowerCase()] ?? "Code";
}

/** A span's attributes as rows, by key; empty values are kept, since a key set to "" says something. */
export function attributeRows(attrs: Record<string, string> | null | undefined): [string, string][] {
  return Object.entries(attrs ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

/** An event's offset from the span's start, in ms; null when either time can't be read. */
export function eventOffsetMs(spanStart: string, event: Pick<TraceSpanEvent, "time">): number | null {
  const a = Date.parse(spanStart);
  const b = Date.parse(event.time);
  return Number.isNaN(a) || Number.isNaN(b) ? null : Math.max(0, b - a);
}

/** The span's exception as its `exception` event reports it, for the panel's error block; null without one. */
export function spanException(span: Pick<TraceSpan, "events">): { type: string; message: string; stack: string } | null {
  const e = (span.events ?? []).find((ev) => ev.name === "exception");
  if (!e) return null;
  const a = e.attributes ?? {};
  return { type: a["exception.type"] ?? "", message: a["exception.message"] ?? "", stack: a["exception.stacktrace"] ?? "" };
}

/** The events the panel lists below the attributes: all but the exception, which has its own block. */
export function otherEvents(span: Pick<TraceSpan, "events">): TraceSpanEvent[] {
  return (span.events ?? []).filter((ev) => ev.name !== "exception");
}
