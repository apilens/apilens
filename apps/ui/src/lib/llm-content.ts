// Pure helpers for the prompt and reply of an LLM call (P8.6): how a message's text splits into
// text and the markers the SDKs and the edge put in it (redacted values, media, cuts), each
// role's label, tool arguments pretty-printed, and the notes under a transcript. No React.

import type { LlmContent, LlmMessage } from "./identity";

/** A run of a message's text: plain, or a marker to set apart. */
export type TextPart = { kind: "text" | "redacted" | "media" | "truncated"; text: string };

// `[redacted]`, `[image 412 KB sha256:…]` / `[audio …]` / `[file …]` / bare `[image]`, and the cut marker.
const MARKER = /\[redacted\]|\[(?:image|audio|file)(?: [0-9]+ KB sha256:[0-9a-f]+)?\]|…\[truncated\]/g;

/** Splits text at the markers, in order; empty text is no parts. */
export function textParts(text: string): TextPart[] {
  const out: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(MARKER)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    const kind = m[0] === "[redacted]" ? "redacted" : m[0].startsWith("…") ? "truncated" : "media";
    out.push({ kind, text: m[0] });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/** The heading of a message: who it is from (a tool result names its tool when known). */
export function roleLabel(m: Pick<LlmMessage, "role" | "name">, reply = false): string {
  switch (m.role) {
    case "system":
      return "System";
    case "user":
      return "User";
    case "tool":
      return m.name ? `Tool result · ${m.name}` : "Tool result";
    default:
      return reply ? "Reply" : "Assistant";
  }
}

/** Tool arguments indented when they are JSON (as sent otherwise, a cut one included). */
export function prettyArgs(args: string): string {
  if (!args.trim()) return "";
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

/** How many messages a transcript shows, the reply included. */
export function messageCount(c: Pick<LlmContent, "messages" | "reply">): number {
  return c.messages.length + (c.reply ? 1 : 0);
}

/** The notes under a captured transcript: what was cut and what expired. */
export function contentNotes(c: Pick<LlmContent, "truncated" | "expired">): string[] {
  const notes: string[] = [];
  if (c.truncated) notes.push("Some text was cut to the size caps (64 KB a message, 256 KB a call).");
  if (c.expired) notes.push(c.expired === 1 ? "1 message is no longer kept." : `${c.expired} messages are no longer kept.`);
  return notes;
}

/** A message heading's parts: the role word (set in capitals) and a tool result's tool name (as written). */
export function roleWord(m: Pick<LlmMessage, "role" | "name">, reply = false): { word: string; tool: string } {
  if (m.role === "tool") return { word: "Tool result", tool: m.name };
  return { word: roleLabel(m, reply), tool: "" };
}

/** A tool result's text indented, when it is a JSON object or array; null to show it as text. */
export function jsonBlock(text: string): string | null {
  const t = text.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return null;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}

/** Long enough to clamp (about 12 lines at the drawer's width): over 12 lines or 1,200 characters. */
export function isLongText(text: string): boolean {
  return text.length > 1200 || text.split("\n").length > 12;
}
