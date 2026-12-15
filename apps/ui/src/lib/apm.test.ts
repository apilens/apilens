import { describe, expect, it } from "vitest";
import { correlate, deltaText, endpointsByTime, facetTotal, impactOf, insightText, parsePerfQuery, perfHref, rankCorrelations, selectionCond, slowPresets, topDependencies } from "./apm";
import type { DependencyRow, EndpointTraffic } from "./identity";

describe("the URL", () => {
  it("reads and writes the Explorer state", () => {
    const q = parsePerfQuery({ range: "6h", env: "production", tab: "explorer", slow: "1200" });
    expect(q).toEqual({ range: "6h", env: "production", tab: "explorer", mode: "duration", slow: 1200, fail: "5xx" });
    expect(perfHref("shop", q)).toBe("/project/shop/performance?range=6h&env=production&tab=explorer&slow=1200");
    expect(parsePerfQuery(Object.fromEntries(new URL(perfHref("shop", q), "http://x").searchParams))).toEqual(q);
  });
  it("drops what it does not know", () => {
    expect(parsePerfQuery({ range: "3d", tab: "nope", slow: "-5", mode: "x", fail: "3xx" })).toMatchObject({ range: "24h", tab: "overview", slow: 0, mode: "duration", fail: "5xx" });
    expect(perfHref("shop", { tab: "explorer", mode: "errors", fail: "4xx" })).toBe("/project/shop/performance?tab=explorer&mode=errors&fail=4xx");
    expect(perfHref("shop", { tab: "overview", slow: 900 })).toBe("/project/shop/performance");
  });
});

describe("the selection", () => {
  it("is a latency or status condition", () => {
    expect(selectionCond({ mode: "duration", fail: "5xx" }, 412.4)).toBe("latency:gt:412");
    expect(selectionCond({ mode: "errors", fail: "4xx" }, 0)).toBe("status:eq:4xx");
  });
  it("offers percentile presets that exist", () => {
    expect(slowPresets({ p50_ms: 86, p75_ms: 0, p95_ms: 412.2, p99_ms: 1900 })).toEqual([
      { label: "p50", ms: 86 },
      { label: "p95", ms: 412 },
      { label: "p99", ms: 1900 },
    ]);
  });
});

describe("correlate", () => {
  const f = { field: "release" as const, label: "release" };
  it("lists values over-represented in the selection", () => {
    const rows = correlate(
      f,
      [
        { value: "2.14.0", label: "2.14.0", count: 92 },
        { value: "2.13.4", label: "2.13.4", count: 8 },
      ],
      [
        { value: "2.14.0", label: "2.14.0", count: 310 },
        { value: "2.13.4", label: "2.13.4", count: 690 },
      ],
      100,
      1000,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ value: "2.14.0", selectionShare: 0.92, baselineShare: 0.31, impact: "high" });
    expect(rows[0].score).toBeCloseTo(0.61);
  });
  it("never lets the baseline count fall below the selection's", () => {
    const [r] = correlate(f, [{ value: "a", label: "", count: 10 }], [], 10, 100);
    expect(r).toMatchObject({ baseline: 10, label: "a" });
  });
  it("leaves out rare values and empty totals", () => {
    expect(correlate(f, [{ value: "x", label: "x", count: 1 }], [{ value: "x", label: "x", count: 1 }], 100, 1000)).toEqual([]);
    expect(correlate(f, [{ value: "x", label: "x", count: 1 }], [], 0, 10)).toEqual([]);
  });
  it("ranks and words the strongest", () => {
    const a = correlate(f, [{ value: "a", label: "a", count: 50 }], [{ value: "a", label: "a", count: 100 }], 100, 1000);
    const b = correlate({ field: "consumer", label: "consumer" }, [{ value: "b", label: "acme", count: 80 }], [{ value: "b", label: "acme", count: 100 }], 100, 1000);
    const ranked = rankCorrelations([...a, ...b]);
    expect(ranked.map((r) => r.value)).toEqual(["b", "a"]);
    expect(insightText(ranked[0], "slow requests", 100)).toBe("100 slow requests. 80% of them have consumer = acme, against 10% of all requests.");
    expect(insightText(undefined, "slow requests", 0)).toBe("No slow requests in this window.");
    expect(impactOf(0.2)).toBe("medium");
    expect(impactOf(0.05)).toBe("low");
    expect(facetTotal([{ value: "GET", label: "GET", count: 3 }, { value: "POST", label: "POST", count: 4 }])).toBe(7);
  });
});

describe("overview helpers", () => {
  it("words deltas with the right tone", () => {
    expect(deltaText(110, 100, false)).toEqual({ text: "+10.0% vs previous", tone: "good" });
    expect(deltaText(538, 412, true, "ms")).toEqual({ text: "+126 ms vs previous", tone: "bad" });
    expect(deltaText(0.94, 0.92, false, "pts")).toEqual({ text: "+0.02 vs previous", tone: "good" });
    expect(deltaText(1, null, true)).toBeNull();
    expect(deltaText(5, 0, true)).toBeNull();
  });
  it("ranks dependencies and endpoints by time", () => {
    const dep = (target: string, total_ms: number) => ({ kind: "db", system: "pg", target, operation: "SELECT", total_ms }) as DependencyRow;
    expect(topDependencies([dep("a", 10), dep("b", 30), dep("c", 0)]).map((d) => [d.row.target, d.share])).toEqual([
      ["b", 0.75],
      ["a", 0.25],
    ]);
    const ep = (path: string, requests: number, total_time_ms: number) => ({ method: "GET", path, requests, total_time_ms, p50_ms: 1 }) as EndpointTraffic;
    const rows = endpointsByTime([ep("/a", 60, 100), ep("/b", 120, 300), ep("/c", 0, 0)], 60);
    expect(rows.map((r) => [r.ep.path, r.perMin, r.share])).toEqual([
      ["/b", 2, 0.75],
      ["/a", 1, 0.25],
    ]);
  });
});

describe("Explore links", () => {
  it("are conditions Explore reads", async () => {
    const { parseCond } = await import("./explore-query");
    for (const c of ["latency:gt:412", "status:eq:5xx", "env:eq:production", "release:eq:2.14.0", "path:eq:/v1/charges", "consumer:eq:acme", "consumer_group:eq:partners", "method:eq:GET"]) {
      expect(parseCond(c), c).not.toBeNull();
    }
  });
});
