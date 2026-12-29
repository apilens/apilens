import { describe, expect, it } from "vitest";
import { clockTime, groupByDay, sentenceParts } from "./activity-feed";

describe("Activity feed (Figma 09)", () => {
  const now = Date.parse("2026-12-28T15:00:00Z");

  it("groups events by day in the reader's time zone: Today, Yesterday, then the date", () => {
    const events = [
      { id: "a", time: "2026-12-28T12:40:00Z" },
      { id: "b", time: "2026-12-28T09:15:00Z" },
      { id: "c", time: "2026-12-27T18:21:00Z" },
      { id: "d", time: "2026-12-24T10:30:00Z" },
      { id: "e", time: "2025-12-24T10:30:00Z" },
    ];
    const groups = groupByDay(events, "UTC", now);
    expect(groups.map((g) => [g.label, g.events.map((e) => e.id)])).toEqual([
      ["Today", ["a", "b"]],
      ["Yesterday", ["c"]],
      ["Dec 24", ["d"]],
      ["Dec 24, 2025", ["e"]],
    ]);
    // 23:30 UTC on the 27th is already the 28th in Kolkata.
    expect(groupByDay([{ time: "2026-12-27T23:30:00Z" }], "Asia/Kolkata", now)[0].label).toBe("Today");
  });

  it("shows the wall time, 24-hour", () => {
    expect(clockTime("2026-12-28T09:05:00Z", "UTC")).toBe("09:05");
    expect(clockTime("2026-12-28T09:05:00Z", "Asia/Kolkata")).toBe("14:35");
    expect(clockTime("not a time", "UTC")).toBe("");
  });

  it("splits a sentence into who, what and the thing it was done to", () => {
    expect(sentenceParts("Neel Bhatt rotated the key checkout-api prod", "Neel Bhatt", "checkout-api prod")).toEqual({
      actor: "Neel Bhatt",
      before: " rotated the key ",
      object: "checkout-api prod",
      after: "",
    });
    expect(sentenceParts("System signed in", "Neel", undefined)).toEqual({ actor: "", before: "System signed in", object: "", after: "" });
    expect(sentenceParts("Ada changed it", "Ada", "missing")).toEqual({ actor: "Ada", before: " changed it", object: "", after: "" });
  });
});
