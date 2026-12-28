import { describe, expect, it } from "vitest";
import { daysAgo, rangeOf } from "./activity-filters";

const now = new Date("2026-12-28T12:00:00Z");

describe("activity date range", () => {
  it("writes a preset as the date that many days back", () => {
    expect(daysAgo(30, now)).toBe("2026-11-28");
    expect(daysAgo(1, now)).toBe("2026-12-27");
  });

  it("reads the URL's dates back as the preset, any time, or custom", () => {
    expect(rangeOf({}, now)).toBe("");
    expect(rangeOf({ from: "2026-11-28" }, now)).toBe("30");
    expect(rangeOf({ from: "2026-12-21" }, now)).toBe("7");
    expect(rangeOf({ from: "2026-12-01" }, now)).toBe("custom");
    expect(rangeOf({ from: "2026-11-28", to: "2026-12-01" }, now)).toBe("custom");
  });
});
