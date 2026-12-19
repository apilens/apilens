import { describe, expect, it } from "vitest";
import { consumerCountsOf, countOf, endpointCountKey, endpointCountsOf, pagedCounts, warningLogsHref, whenLogsOn, warningsLabel, type FacetPage } from "./log-counts";

const page = (values: [string, number][] | null, has_more = false): FacetPage => ({ values: values && values.map(([value, count]) => ({ value, label: "", count })), has_more });

describe("pagedCounts", () => {
  it("reads every page until the list ends, so a missing key is a true zero", async () => {
    const offsets: number[] = [];
    const counts = await pagedCounts(async (offset) => {
      offsets.push(offset);
      return offset === 0 ? page([["GET /a", 3]], true) : page([["GET /b", 1]]);
    });
    expect(offsets).toEqual([0, 50]);
    expect(counts?.get("GET /a")).toBe(3);
    expect(countOf(counts, "GET /none")).toBe(0);
  });
  it("is unknown when a page cannot be read or the list runs past what the API pages", async () => {
    expect(await pagedCounts(async () => null)).toBeNull();
    expect(await pagedCounts(async () => page([["GET /a", 1]], true))).toBeNull();
  });
  it("lists a null values array as empty", async () => {
    expect((await pagedCounts(async () => page(null)))?.size).toBe(0);
  });
});

describe("whenLogsOn", () => {
  it("reads nothing and leaves the counts undefined while the Logs section is off", async () => {
    let reads = 0;
    const load = async () => (reads++, new Map([["x", 1]]));
    expect(await whenLogsOn(false, load)).toBeUndefined();
    expect(reads).toBe(0);
    expect(countOf((await whenLogsOn(true, load)) ?? null, "x")).toBe(1);
  });
});

describe("countOf", () => {
  it("is null while unknown, zero when absent", () => {
    expect(countOf(null, "x")).toBeNull();
    expect(countOf(new Map([["x", 2]]), "y")).toBe(0);
  });
});

describe("endpointCountsOf", () => {
  it("asks once per app and keys counts by app, method and route", async () => {
    const seen: { app: string; offset: number }[] = [];
    const counts = await endpointCountsOf(
      [{ app_id: "a1" }, { app_id: "a2" }, { app_id: "a1" }],
      async (app, offset) => {
        seen.push({ app, offset });
        return page([["POST /orders", app === "a1" ? 3 : 1]]);
      },
    );
    expect(seen.map((s) => s.app).sort()).toEqual(["a1", "a2"]);
    expect(countOf(counts, endpointCountKey("a1", "post", "/orders"))).toBe(3);
    expect(countOf(counts, endpointCountKey("a2", "POST", "/orders"))).toBe(1);
    expect(countOf(counts, endpointCountKey("a2", "GET", "/orders"))).toBe(0);
  });
  it("is unknown when any app's read fails", async () => {
    expect(await endpointCountsOf([{ app_id: "a1" }], async () => null)).toBeNull();
  });
});

describe("consumerCountsOf", () => {
  it("narrows each read to at most 50 consumers as eq alternatives", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `u${i}`);
    const filters: string[][] = [];
    const counts = await consumerCountsOf(ids, async (f) => {
      filters.push(f);
      return page(f[0] === "consumer:eq:u0" ? [["u0", 4]] : []);
    });
    expect(filters.map((f) => f.length)).toEqual([50, 50, 20]);
    expect(filters[0][1]).toBe("consumer:eq:u1");
    expect(countOf(counts, "u0")).toBe(4);
    expect(countOf(counts, "u119")).toBe(0);
  });
  it("asks nothing for no consumers", async () => {
    expect((await consumerCountsOf([], async () => null))?.size).toBe(0);
  });
  it("is unknown when a read fails", async () => {
    expect(await consumerCountsOf(["u"], async () => null)).toBeNull();
  });
});

describe("warningLogsHref", () => {
  it("opens Logs at warning and above with the filter, range and environment in the URL", () => {
    expect(warningLogsHref("shop", { range: "24h", env: "production" }, ["endpoint:eq:POST /orders", "app:eq:a1"])).toBe(
      "/project/shop/logs?range=24h&env=production&level=warning&filter=endpoint%3Aeq%3APOST+%2Forders&filter=app%3Aeq%3Aa1",
    );
  });
  it("leaves out an all-environments scope and keeps a picked window", () => {
    expect(warningLogsHref("shop", { range: "1h", env: "all", from: "2026-12-09T09:00:00Z", to: "2026-12-09T09:30:00Z" }, ["consumer:eq:u1"])).toBe(
      "/project/shop/logs?level=warning&filter=consumer%3Aeq%3Au1&from=2026-12-09T09%3A00%3A00Z&to=2026-12-09T09%3A30%3A00Z",
    );
  });
});

describe("warningsLabel", () => {
  it("reads a zero as zero and an unknown as a dash", () => {
    expect(warningsLabel(0)).toBe("0");
    expect(warningsLabel(1234)).toBe("1,234");
    expect(warningsLabel(null)).toBe("–");
  });
});
