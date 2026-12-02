import { describe, expect, it } from "vitest";
import { contentNotes, isLongText, jsonBlock, messageCount, prettyArgs, roleLabel, roleWord, textParts } from "./llm-content";

describe("textParts", () => {
  it("sets the markers apart from the text, in order", () => {
    expect(textParts("Mail [redacted] about\n[image 2 KB sha256:2fbb20071d9a] and [image] then cut…[truncated]")).toEqual([
      { kind: "text", text: "Mail " },
      { kind: "redacted", text: "[redacted]" },
      { kind: "text", text: " about\n" },
      { kind: "media", text: "[image 2 KB sha256:2fbb20071d9a]" },
      { kind: "text", text: " and " },
      { kind: "media", text: "[image]" },
      { kind: "text", text: " then cut" },
      { kind: "truncated", text: "…[truncated]" },
    ]);
  });
  it("leaves look-alikes as text", () => {
    expect(textParts("[images] [audio 2 MB] [redact]")).toEqual([{ kind: "text", text: "[images] [audio 2 MB] [redact]" }]);
    expect(textParts("")).toEqual([]);
  });
});

describe("roleLabel", () => {
  it("names each role, a tool result by its tool, the reply apart", () => {
    expect(roleLabel({ role: "system", name: "" })).toBe("System");
    expect(roleLabel({ role: "user", name: "" })).toBe("User");
    expect(roleLabel({ role: "assistant", name: "" })).toBe("Assistant");
    expect(roleLabel({ role: "assistant", name: "" }, true)).toBe("Reply");
    expect(roleLabel({ role: "tool", name: "lookup" })).toBe("Tool result · lookup");
    expect(roleLabel({ role: "tool", name: "" })).toBe("Tool result");
  });
});

describe("prettyArgs", () => {
  it("indents JSON and keeps anything else as sent", () => {
    expect(prettyArgs('{"order":7}')).toBe('{\n  "order": 7\n}');
    expect(prettyArgs('{"order":…[truncated]')).toBe('{"order":…[truncated]');
    expect(prettyArgs("  ")).toBe("");
  });
});

describe("notes", () => {
  it("counts messages with the reply and says what was cut or expired", () => {
    expect(messageCount({ messages: [], reply: null })).toBe(0);
    expect(messageCount({ messages: [{} as never, {} as never], reply: {} as never })).toBe(3);
    expect(contentNotes({ truncated: false, expired: 0 })).toEqual([]);
    expect(contentNotes({ truncated: true, expired: 2 })).toEqual([
      "Some text was cut to the size caps (64 KB a message, 256 KB a call).",
      "2 messages are no longer kept.",
    ]);
    expect(contentNotes({ truncated: false, expired: 1 })).toEqual(["1 message is no longer kept."]);
  });
});

describe("tool results and long text", () => {
  it("pretty-prints a tool result only when it is a JSON object or array", () => {
    expect(jsonBlock('{"status":"shipped","eta":"2026-11-08"}')).toBe('{\n  "status": "shipped",\n  "eta": "2026-11-08"\n}');
    expect(jsonBlock("[1,2]")).toBe("[\n  1,\n  2\n]");
    expect(jsonBlock("18C and sunny")).toBeNull();
    expect(jsonBlock('"just a string"')).toBeNull();
    expect(jsonBlock('{"cut":…[truncated]')).toBeNull();
  });
  it("clamps text past 12 lines or 1,200 characters", () => {
    expect(isLongText("short")).toBe(false);
    expect(isLongText("a\n".repeat(13))).toBe(true);
    expect(isLongText("x".repeat(1201))).toBe(true);
  });
});

describe("roleWord", () => {
  it("is the role alone; a tool result's tool name goes apart, as written", () => {
    expect(roleWord({ role: "tool", name: "lookup_order" })).toEqual({ word: "Tool result", tool: "lookup_order" });
    expect(roleWord({ role: "tool", name: "" })).toEqual({ word: "Tool result", tool: "" });
    expect(roleWord({ role: "assistant", name: "" }, true)).toEqual({ word: "Reply", tool: "" });
    expect(roleWord({ role: "system", name: "ignored" })).toEqual({ word: "System", tool: "" });
  });
});
