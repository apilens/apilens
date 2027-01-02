import { describe, expect, it } from "vitest";
import { attributeRows, eventOffsetMs, otherEvents, spanException, spanKindWords } from "./span-panel";

describe("the span panel", () => {
  it("names what a span does in plain words", () => {
    expect(spanKindWords({ dep_kind: "db", kind: "client" })).toBe("Database query");
    expect(spanKindWords({ dep_kind: "http", kind: "client" })).toBe("HTTP call");
    expect(spanKindWords({ dep_kind: "", kind: "server" })).toBe("Request");
    expect(spanKindWords({ dep_kind: "", kind: "CLIENT" })).toBe("Outgoing call");
    expect(spanKindWords({ dep_kind: "", kind: "something-new" })).toBe("Code");
  });

  it("lists attributes by key, keeping empty values", () => {
    expect(attributeRows({ "db.system": "postgresql", "db.name": "", "a.b": "1" })).toEqual([
      ["a.b", "1"],
      ["db.name", ""],
      ["db.system", "postgresql"],
    ]);
    expect(attributeRows(null)).toEqual([]);
  });

  it("puts an event at its offset from the span's start", () => {
    expect(eventOffsetMs("2026-12-30T10:00:00.000Z", { time: "2026-12-30T10:00:00.250Z" })).toBe(250);
    expect(eventOffsetMs("nope", { time: "2026-12-30T10:00:00Z" })).toBeNull();
  });

  it("takes the exception from its event and lists the other events apart", () => {
    const events = [
      { time: "t", name: "retry", attributes: null },
      { time: "t", name: "exception", attributes: { "exception.type": "ValueError", "exception.message": "bad", "exception.stacktrace": "line 1" } },
    ];
    expect(spanException({ events })).toEqual({ type: "ValueError", message: "bad", stack: "line 1" });
    expect(otherEvents({ events }).map((e) => e.name)).toEqual(["retry"]);
    expect(spanException({ events: null })).toBeNull();
  });
});
