import { describe, expect, it } from "vitest";
import type { TraceBrowser } from "./identity";
import { BROWSER_SERVICE, browserRootSpan, isBrowserCall, onPageAxis, pageLoad, vitalBadges, vitalTip, withBrowserRoot } from "./trace-vitals";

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

describe("vital badges", () => {
  const mark = (name: "TTFB" | "FCP" | "LCP", value: number, rating: "good" | "fair" | "poor" = "good") => ({ name, ms: value, value, rating, label: "" });

  it("merges marks that fall close together and keeps the worst rating", () => {
    const b = vitalBadges([
      { mark: mark("FCP", 36), x: 40 },
      { mark: mark("TTFB", 3, "fair"), x: 10 },
      { mark: mark("LCP", 45), x: 300 },
    ]);
    expect(b.map((x) => [x.x, x.marks.map((m) => m.name), x.rating])).toEqual([
      [10, ["TTFB", "FCP"], "fair"],
      [300, ["LCP"], "good"],
    ]);
  });

  it("says what a line means in its tooltip", () => {
    expect(vitalTip(mark("LCP", 45))).toBe("LCP · 45 ms · good — when the biggest thing on the page finished showing");
  });
});

describe("the browser call as the root", () => {
  const browser = {
    view_path: "/products",
    browser_name: "Chrome",
    browser_version: "131",
    os_name: "Linux",
    vitals: [],
    call: { span_id: "b1", method: "get", url_host: "shop", url_path: "/api/products", status_code: 200, start: "2026-12-30T12:00:00Z", duration_ms: 12 },
  };
  const server = { span_id: "s1", parent_span_id: "b1" };

  it("leads the trace when the server's first span points to it", () => {
    const root = browserRootSpan(browser, [server]);
    expect(root).toMatchObject({ span_id: "b1", parent_span_id: "", name: "GET /api/products", service_name: BROWSER_SERVICE, duration_ms: 12, status: "ok" });
    expect(root && isBrowserCall(root)).toBe(true);
  });

  it("is not added when no span points to it, or it is stored already", () => {
    expect(browserRootSpan(browser, [{ span_id: "s1", parent_span_id: "x" }])).toBeNull();
    expect(browserRootSpan(browser, [server, { span_id: "b1", parent_span_id: "" }])).toBeNull();
    expect(browserRootSpan({ ...browser, call: undefined }, [server])).toBeNull();
  });

  it("puts it on top of the trace's spans", () => {
    const span = { span_id: "s1", parent_span_id: "b1", name: "GET /products", kind: "server", service_name: "shop-inventory", start: "2026-12-30T12:00:00.002Z", duration_ms: 5, status: "ok", status_code: 200, dep_kind: "" as const, has_exception: false };
    const r = withBrowserRoot({ spans: [span] }, browser);
    expect(r.rooted).toBe(true);
    expect(r.trace.spans.map((s) => s.span_id)).toEqual(["b1", "s1"]);
  });
});
