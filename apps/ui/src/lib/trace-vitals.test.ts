import { describe, expect, it } from "vitest";
import type { TraceBrowser } from "./identity";
import { onPageAxis, pageLoad } from "./trace-vitals";

const traceStart = Date.parse("2026-12-30T10:00:01.000Z");
const tree = { startMs: traceStart, totalMs: 400 };
const browser = (over: Partial<TraceBrowser> = {}): TraceBrowser => ({
  view_path: "/checkout",
  browser_name: "Firefox",
  browser_version: "139",
  os_name: "macOS",
  view_start: "2026-12-30T10:00:00.000Z",
  vitals: [
    { name: "TTFB", value: 80 },
    { name: "FCP", value: 2000 },
    { name: "LCP", value: 4200 },
    { name: "CLS", value: 0.05 },
    { name: "INP", value: 120 },
  ],
  ...over,
});

describe("pageLoad", () => {
  it("starts the axis at navigation start and puts each timed vital at start + value", () => {
    const load = pageLoad(browser(), tree);
    expect(load?.originMs).toBe(Date.parse("2026-12-30T10:00:00.000Z"));
    expect(load?.startMs).toBe(0);
    expect(load?.marks.map((m) => [m.name, m.ms, m.rating])).toEqual([
      ["TTFB", 80, "good"],
      ["FCP", 2000, "fair"],
      ["LCP", 4200, "poor"],
    ]);
    expect(load?.marks[0].label).toBe("TTFB 80 ms · good");
  });

  it("reaches past the trace when a vital comes after it", () => {
    const load = pageLoad(browser(), tree);
    expect(load?.endMs).toBe(Date.parse("2026-12-30T10:00:00.000Z") + 4200);
  });

  it("keeps the trace's start as origin when the page view started after it", () => {
    const load = pageLoad(browser({ view_start: "2026-12-30T10:00:01.100Z", vitals: [{ name: "TTFB", value: 10 }] }), tree);
    expect(load?.originMs).toBe(traceStart);
    expect(load?.startMs).toBe(100);
    expect(load?.marks[0].ms).toBe(110);
  });

  it("is null without a linked view or its start", () => {
    expect(pageLoad(null, tree)).toBeNull();
    expect(pageLoad(browser({ view_start: null }), tree)).toBeNull();
    expect(pageLoad(browser({ view_start: undefined }), tree)).toBeNull();
  });
});

describe("onPageAxis", () => {
  it("moves the tree onto the page load's axis", () => {
    const load = pageLoad(browser(), tree);
    expect(onPageAxis(tree, load)).toEqual({ startMs: Date.parse("2026-12-30T10:00:00.000Z"), totalMs: 4200 });
  });
  it("leaves the tree alone without a page load", () => {
    expect(onPageAxis(tree, null)).toBe(tree);
  });
});
