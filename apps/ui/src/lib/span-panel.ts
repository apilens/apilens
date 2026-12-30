// The waterfall's span panel: what a span is in plain words, and its stored details in the order the
// panel lists them. Reads `GET /traces/{trace_id}/spans/{span_id}` through the page's route handler.
import type { EstimateReliability, LightSpan, TraceSpan, TraceSpanEvent } from "./identity";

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

// Self time ---------------------------------------------------------------------------------------

/**
 * The span's own time: its duration less the part its child spans cover (their union, clipped to the
 * span), so work done in children is not counted twice. Never below zero.
 */
export function selfTimeMs(span: Pick<LightSpan, "start" | "duration_ms">, children: readonly Pick<LightSpan, "start" | "duration_ms">[]): number {
  const s = Date.parse(span.start);
  if (Number.isNaN(s)) return span.duration_ms;
  const e = s + span.duration_ms;
  const parts = children
    .map((c) => {
      const a = Date.parse(c.start);
      return Number.isNaN(a) ? null : ([Math.max(s, a), Math.min(e, a + c.duration_ms)] as [number, number]);
    })
    .filter((p): p is [number, number] => p !== null && p[1] > p[0])
    .sort((x, y) => x[0] - y[0]);
  let covered = 0;
  let at = s;
  for (const [a, b] of parts) {
    const from = Math.max(a, at);
    if (b > from) covered += b - from;
    at = Math.max(at, b);
  }
  return Math.max(0, span.duration_ms - covered);
}

// Compared with usual -----------------------------------------------------------------------------

/** How a span usually runs, from the route handler over `GET /traces/span-stats` (null: none stored). */
export type SpanUsual = { avg_ms: number; p50_ms: number; p95_ms: number; samples: number; reliability: EstimateReliability };
export type SpanUsualAnswer = { ok: true; usual: SpanUsual | null };

/** Fewer stored spans than this say too little about "usual" to compare with. */
export const USUAL_MIN_SAMPLES = 5;

export type UsualTone = "good" | "plain" | "warn" | "bad";

/**
 * One span's duration next to its usual (the mean of the same service and name): within 10% it is
 * about usual; faster in green; slower in amber, and in red from twice the usual. Null without enough
 * samples or a usual of zero.
 */
export function usualComparison(durationMs: number, avgMs: number, samples: number): { text: string; tone: UsualTone } | null {
  if (samples < USUAL_MIN_SAMPLES || !(avgMs > 0)) return null;
  const share = (durationMs - avgMs) / avgMs;
  // Under a millisecond apart is noise, however large the share (1 ms against 0.5 ms is "2×").
  if (Math.abs(share) < 0.1 || Math.abs(durationMs - avgMs) < 1) return { text: "About usual", tone: "plain" };
  if (share < 0) return { text: `${Math.round(-share * 100)}% faster than usual`, tone: "good" };
  if (durationMs >= 2 * avgMs) return { text: `${(durationMs / avgMs).toFixed(durationMs / avgMs >= 10 ? 0 : 1)}× slower than usual`, tone: "bad" };
  return { text: `${Math.round(share * 100)}% slower than usual`, tone: "warn" };
}

// Attributes as a tree ----------------------------------------------------------------------------

/** One row of the attribute tree: a group of keys sharing a dotted prefix, or a key with its value. */
export type AttrNode = { type: "group"; name: string; path: string; children: AttrNode[] } | { type: "leaf"; name: string; path: string; value: string };

/**
 * Attributes grouped by their dotted prefix (`db.name`, `db.system` under `db`), deeper where keys
 * share more. A prefix only one key uses stays part of that key's name, so the tree has no groups of
 * one. Groups first, then keys, each by name.
 */
export function attributeTree(rows: readonly [string, string][]): AttrNode[] {
  const build = (items: { rest: string[]; key: string; value: string }[], prefix: string): AttrNode[] => {
    const groups = new Map<string, typeof items>();
    const leaves: AttrNode[] = [];
    for (const it of items) {
      if (it.rest.length > 1) {
        const head = it.rest[0];
        groups.set(head, [...(groups.get(head) ?? []), it]);
      } else leaves.push({ type: "leaf", name: it.rest.join("."), path: it.key, value: it.value });
    }
    const out: AttrNode[] = [];
    for (const [head, members] of groups) {
      const path = prefix ? `${prefix}.${head}` : head;
      if (members.length === 1) leaves.push({ type: "leaf", name: members[0].rest.join("."), path: members[0].key, value: members[0].value });
      else out.push({ type: "group", name: head, path, children: build(members.map((m) => ({ ...m, rest: m.rest.slice(1) })), path) });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    leaves.sort((a, b) => a.name.localeCompare(b.name));
    return [...out, ...leaves];
  };
  return build(
    rows.map(([key, value]) => ({ key, value, rest: key.split(".").filter(Boolean).length ? key.split(".") : [key] })),
    "",
  );
}

/** Rows whose key or value contains `needle`, any letter case; all rows for an empty one. */
export function filterAttributes(rows: readonly [string, string][], needle: string): [string, string][] {
  const n = needle.trim().toLowerCase();
  return n ? rows.filter(([k, v]) => k.toLowerCase().includes(n) || v.toLowerCase().includes(n)) : [...rows];
}


// An error log as one card --------------------------------------------------------------------------

/** How many of a stack trace's last lines show before "Show full trace": where it broke. */
export const STACK_TAIL = 8;

/**
 * An error log's exception: its type and message from the log's exception attributes, else from a
 * message written `Type: message` (`main.PaymentGatewayError: payment gateway timed out`).
 */
export function errorParts(message: string, attributes: Record<string, string> | null | undefined): { type: string; message: string } {
  const type = attributes?.["exception.type"]?.trim() ?? "";
  const text = attributes?.["exception.message"]?.trim() ?? "";
  if (type || text) return { type, message: text || message.trim() };
  const m = /^([A-Za-z_$][\w$.]*(?:Error|Exception|Fault|Panic|Failure)):\s*([\s\S]*)$/.exec(message.trim());
  return m ? { type: m[1], message: m[2].trim() } : { type: "", message: message.trim() };
}

/** A stack trace's lines split into what shows at first (its last STACK_TAIL) and how many are folded above. */
export function stackTail(stack: string, tail = STACK_TAIL): { shown: string; folded: number } {
  const lines = stack.replace(/\s+$/, "").split("\n");
  if (lines.length <= tail) return { shown: lines.join("\n"), folded: 0 };
  return { shown: lines.slice(-tail).join("\n"), folded: lines.length - tail };
}

/** A log's attributes without the exception's own (its type, message and stack show in the card). */
export function otherLogAttributes(attributes: Record<string, string> | null | undefined): [string, string][] {
  return attributeRows(attributes ?? undefined).filter(([k]) => !k.startsWith("exception."));
}

/** A span's time read exactly, for its details: 0.42 ms, 5.1 ms, 87 ms, 1.25 s (never "<1 ms"). */
export function preciseMs(ms: number): string {
  if (!(ms > 0)) return "0 ms";
  if (ms < 0.01) return "<0.01 ms";
  if (ms < 1) return `${Number(ms.toFixed(2))} ms`;
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${Number((ms / 1000).toFixed(2))} s`;
}
