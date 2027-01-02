import { describe, expect, it } from "vitest";
import { exploreHrefFor } from "./explore";
import {
  rangeWords,
  trafficTotals,
  endpointExportRows,
  endpointsCsv,
  windowRange,
  apdexRating,
  appName,
  appOptions,
  endpointHref,
  formatApdex,
  formatLatency,
  latencyTop,
  lineY,
  linePath,
  parseAppParam,
  parseEndpointSearch,
  parseTrafficQuery,
  readWindow,
  plotWidth,
  scopeText,
  searchEndpoints,
  statusRows,
  trafficHref,
  trafficRangeOf,
  tracesWindow,
} from "./traffic";
import { parseTracesQuery, tracesHref } from "./traces";
import { traceHref } from "./routes";
import { parseTraceLink } from "./trace";

const SHOP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const BILLING = "8a2d3b4c-5e6f-4a71-9bac-1d2e3f4a5b6c";

describe("parseTrafficQuery", () => {
  it("defaults to the last 24 hours in all environments", () => {
    expect(parseTrafficQuery({})).toEqual({ range: "24h", env: "", app: "", method: "", path: "", from: "", to: "", consumer: "", metrics: [], status: "" });
  });

  it("reads a known range and an environment", () => {
    expect(parseTrafficQuery({ range: "7d", env: "production" })).toEqual({ range: "7d", env: "production", app: "", method: "", path: "", from: "", to: "", consumer: "", metrics: [], status: "" });
    expect(parseTrafficQuery({ range: ["1h", "7d"], env: [" staging "] })).toEqual({ range: "1h", env: "staging", app: "", method: "", path: "", from: "", to: "", consumer: "", metrics: [], status: "" });
  });

  it("falls back on an unknown range or an environment name the API would refuse", () => {
    expect(parseTrafficQuery({ range: "30d", env: "x".repeat(65) })).toEqual({ range: "24h", env: "", app: "", method: "", path: "", from: "", to: "", consumer: "", metrics: [], status: "" });
  });

  it("keeps a relative range the API lacks as `last`, read through the range that holds it", () => {
    expect(trafficRangeOf("10m")).toEqual({ range: "1h", last: "10m" });
    expect(trafficRangeOf("3h")).toEqual({ range: "6h", last: "3h" });
    expect(trafficRangeOf("6h")).toEqual({ range: "6h" });
    expect(trafficRangeOf("60m")).toEqual({ range: "1h" });
    expect(trafficRangeOf("30d")).toEqual({ range: "24h" });
    expect(trafficRangeOf("nope")).toEqual({ range: "24h" });
    const q = parseTrafficQuery({ range: "10m", env: "production" });
    expect(trafficHref("shop", q)).toContain("range=10m");
    expect(scopeText(q)).toBe("the last 10 minutes in production");
  });

  it("reads a relative range as a window ending now, and leaves the API's ranges alone", () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    expect(readWindow({ last: "10m" }, now)).toEqual({ from: "2026-12-30T11:50:00Z", to: "2026-12-30T12:00:00Z" });
    expect(readWindow({}, now)).toEqual({});
    expect(readWindow({ last: "10m", from: "2026-12-30T10:00:00Z", to: "2026-12-30T11:00:00Z" }, now)).toEqual({ from: "2026-12-30T10:00:00Z", to: "2026-12-30T11:00:00Z" });
  });

  it("reads the filter bar's method (upper case) and route template, refusing what the API would", () => {
    const q = parseTrafficQuery({ range: "24h", method: "post", path: "/orders/{id}" });
    expect([q.method, q.path]).toEqual(["POST", "/orders/{id}"]);
    const bad = parseTrafficQuery({ method: "GET; DROP", path: "orders" });
    expect([bad.method, bad.path]).toEqual(["", ""]);
    expect(parseTrafficQuery({ path: `/${"x".repeat(1024)}` }).path).toBe("");
  });

  it("reads a window picked on the chart: both ends, in order, at most 7 days apart", () => {
    const q = parseTrafficQuery({ range: "24h", from: "2026-11-21T17:00:00Z", to: "2026-11-21T22:00:00Z" });
    expect([q.from, q.to]).toEqual(["2026-11-21T17:00:00Z", "2026-11-21T22:00:00Z"]);
    expect(windowRange(q)).toBe("6h");
    for (const bad of [
      { from: "2026-11-21T22:00:00Z", to: "2026-11-21T17:00:00Z" },
      { from: "2026-11-01T00:00:00Z", to: "2026-11-21T00:00:00Z" },
      { from: "2026-11-21T17:00:00Z" },
      { from: "yesterday", to: "2026-11-21T22:00:00Z" },
    ]) {
      const b = parseTrafficQuery({ range: "24h", ...bad });
      expect([b.from, b.to]).toEqual(["", ""]);
      expect(windowRange(b)).toBe("24h");
    }
    const href = trafficHref("shop", { range: "24h", env: "", app: "", from: "2026-11-21T17:00:00Z", to: "2026-11-21T22:00:00Z" });
    expect(new URL(href, "http://x").searchParams.get("from")).toBe("2026-11-21T17:00:00Z");
  });

  it("puts the method and route in the page URL, never in an endpoint link", () => {
    const href = trafficHref("shop", { range: "24h", env: "", app: "", method: "POST", path: "/orders/{id}" });
    expect(new URL(href, "http://x").searchParams.get("method")).toBe("POST");
    expect(new URL(href, "http://x").searchParams.get("path")).toBe("/orders/{id}");
    // An endpoint link carries its own method and route, not the page's.
    expect(endpointHref("shop", { method: "GET", path: "/charge" }, { range: "24h", method: "POST", path: "/orders" })).toBe(exploreHrefFor("shop", { range: "24h", method: "GET", path: "/charge" }));
  });
});

describe("trafficHref and endpointHref", () => {
  it("leaves defaults out of the URL", () => {
    expect(trafficHref("shop", {})).toBe("/project/shop/traffic");
    // The range and an explicit "all environments" always travel (#993): a URL without them reads the smart defaults.
    expect(trafficHref("shop", { range: "24h", env: "" })).toBe("/project/shop/traffic?range=24h&env=all");
    expect(trafficHref("shop", { range: "1h", env: "production" })).toBe("/project/shop/traffic?range=1h&env=production");
  });

  it("opens an endpoint's requests in Explore, keeping the scope", () => {
    expect(endpointHref("shop", { method: "get", path: "/orders/{id}" }, { range: "24h", env: "" })).toBe(exploreHrefFor("shop", { range: "24h", env: "", method: "GET", path: "/orders/{id}" }));
    expect(endpointHref("shop", { method: "POST", path: "/charge" }, { range: "7d", env: "staging" })).toBe(exploreHrefFor("shop", { range: "7d", env: "staging", method: "POST", path: "/charge" }));
    expect(endpointHref("shop", { method: "GET", path: "/charge" }, {})).toMatch(/^\/project\/shop\/explore\?/);
  });

  it("says the scope in words", () => {
    expect(scopeText({ range: "1h", env: "" })).toBe("the last 1 hour");
    expect(scopeText({ range: "7d", env: "production" })).toBe("the last 7 days in production");
    expect(scopeText({ range: "7d", env: "production", app: BILLING }, "Billing")).toBe("the last 7 days in production for Billing");
  });

  it("keeps the app in the URL and opens a row's endpoint scoped to its app (#976)", () => {
    expect(trafficHref("shop", { range: "24h", env: "", app: BILLING })).toBe(`/project/shop/traffic?range=24h&env=all&app=${BILLING}`);
    expect(endpointHref("shop", { method: "GET", path: "/charge" }, { range: "1h", env: "", app: BILLING })).toBe(exploreHrefFor("shop", { range: "1h", env: "", app: BILLING, method: "GET", path: "/charge" }));
  });
});

describe("app filter (#976)", () => {
  const apps = [
    { id: SHOP, slug: "shop", name: "Shop" },
    { id: BILLING, slug: "billing", name: "Billing" },
  ];

  it("reads an app id from the URL, all apps otherwise", () => {
    expect(parseTrafficQuery({ app: BILLING.toUpperCase() }).app).toBe(BILLING);
    expect(parseAppParam([BILLING, SHOP])).toBe(BILLING);
    expect(parseAppParam("billing")).toBe("");
    expect(parseAppParam(undefined)).toBe("");
  });

  it("offers All apps first, keeping an app the project no longer lists", () => {
    expect(appOptions(apps, "")).toEqual([
      { value: "", label: "All apps" },
      { value: SHOP, label: "Shop" },
      { value: BILLING, label: "Billing" },
    ]);
    const gone = "9b3e4c5d-6f70-4b82-8cbd-2e3f4a5b6c7d";
    expect(appOptions(apps, gone).at(-1)).toEqual({ value: gone, label: "Unknown app" });
  });

  it("names a row's app", () => {
    expect(appName(apps, BILLING)).toBe("Billing");
    expect(appName(apps, "other")).toBe("Unknown app");
    expect(appName(null, BILLING)).toBe("Unknown app");
  });
});

describe("formatting", () => {
  it("formats latencies in ms and seconds", () => {
    expect(formatLatency(0)).toBe("0 ms");
    expect(formatLatency(0.4)).toBe("<1 ms");
    expect(formatLatency(42.4)).toBe("42 ms");
    expect(formatLatency(999.7)).toBe("1.00 s");
    expect(formatLatency(1240)).toBe("1.24 s");
    expect(formatLatency(12_500)).toBe("12.5 s");
  });

  it("formats Apdex with two decimals and rates it", () => {
    expect(formatApdex(0.9412)).toBe("0.94");
    expect(formatApdex(1)).toBe("1.00");
    expect(formatApdex(null)).toBe("n/a");
    expect(formatApdex(undefined)).toBe("n/a");
    expect([0.97, 0.9, 0.75, 0.6, 0.2].map(apdexRating)).toEqual(["Excellent", "Good", "Fair", "Poor", "Unacceptable"]);
    expect(apdexRating(null)).toBeNull();
  });
});

describe("chart helpers", () => {
  it("splits each bucket into successful, 4xx and 5xx", () => {
    expect(statusRows([{ ts: "t", requests: 100, client_errors: 7, server_errors: 3, p95_ms: 12 }])).toEqual([
      { ts: "t", successful: 90, client_errors: 7, server_errors: 3 },
    ]);
  });

  it("uses a measured width only when it is a real one (no width(-1) race)", () => {
    expect(plotWidth(null)).toBeNull();
    expect(plotWidth(undefined)).toBeNull();
    expect(plotWidth(-1)).toBeNull();
    expect(plotWidth(0)).toBeNull();
    expect(plotWidth(Number.NaN)).toBeNull();
    expect(plotWidth(612.4)).toBe(612);
  });

  it("draws a line through the centre of each bucket against the axis top", () => {
    expect(linePath([], 100, 10, 10)).toBe("");
    expect(linePath([0, 5, 10], 300, 100, 10)).toBe("M50,100L150,50L250,0");
    // Values above the top are clamped to it; a zero top draws along the baseline.
    expect(linePath([20], 100, 100, 10)).toBe("M50,0");
    expect(linePath([0, 0], 100, 100, 0)).toBe("M25,100L75,100");
  });

  it("puts a hovered point's dot where the line is drawn", () => {
    expect(lineY(0, 100, 10)).toBe(100);
    expect(lineY(5, 100, 10)).toBe(50);
    expect(lineY(10, 100, 10)).toBe(0);
    // Clamped like the line: above the top, below zero, not a number, a zero top.
    expect(lineY(20, 100, 10)).toBe(0);
    expect(lineY(-3, 100, 10)).toBe(100);
    expect(lineY(Number.NaN, 100, 10)).toBe(100);
    expect(lineY(0, 100, 0)).toBe(100);
  });

  it("rounds the latency axis up", () => {
    expect(latencyTop([120, 380, 90])).toBe(500);
    expect(latencyTop([])).toBe(1);
  });
});

describe("declared routes and path search (#1003)", () => {
  const ep = (method: string, path: string, discovered = false) => ({
    app_id: SHOP,
    method,
    path,
    requests: discovered ? 0 : 10,
    client_errors: 0,
    server_errors: 0,
    error_rate: 0,
    p50_ms: discovered ? 0 : 12,
    p95_ms: discovered ? 0 : 40,
    ...(discovered ? { apdex: null, discovered_only: true } : { apdex: 1 }),
  });
  const rows = [ep("GET", "/orders/{id}"), ep("POST", "/charge"), ep("GET", "/health", true), ep("DELETE", "/orders/{id}", true)];

  it("reads ?q= trimmed and capped", () => {
    expect(parseEndpointSearch({})).toBe("");
    expect(parseEndpointSearch({ q: "  /orders " })).toBe("/orders");
    expect(parseEndpointSearch({ q: ["/a", "/b"] })).toBe("/a");
    expect(parseEndpointSearch({ q: "x".repeat(300) })).toHaveLength(200);
  });

  it("matches the path or method and path, ignoring case", () => {
    const paths = (q: string) => searchEndpoints(rows, q).map((e) => `${e.method} ${e.path}`);
    expect(paths("")).toHaveLength(4);
    expect(paths("ORDERS")).toEqual(["GET /orders/{id}", "DELETE /orders/{id}"]);
    expect(paths("post /ch")).toEqual(["POST /charge"]);
    expect(paths("/nothing")).toEqual([]);
  });
});

describe("consumer and endpoint metric filters", () => {
  it("reads ?consumer= and ?m= conditions, dropping what the API would refuse", () => {
    const q = parseTrafficQuery({ consumer: " acme ", m: ["p95:gt:500", "client_errors:lt:2%", "p99:gt:5"] });
    expect(q.consumer).toBe("acme");
    expect(q.metrics).toEqual([
      { field: "client_errors", op: "lt", value: 2, pct: true },
      { field: "p95", op: "gt", value: 500, pct: false },
    ]);
    expect(parseTrafficQuery({ consumer: "x".repeat(257) }).consumer).toBe("");
  });
  it("writes them back into the page URL, so the sidebar, the filter bar and links agree", () => {
    const q = parseTrafficQuery({ range: "24h", env: "production", consumer: "acme", m: ["server_errors:eq:0", "p95:gt:1500"] });
    const href = trafficHref("shop", q);
    expect(href).toBe("/project/shop/traffic?range=24h&env=production&consumer=acme&m=server_errors%3Aeq%3A0&m=p95%3Agt%3A1500");
    const back = parseTrafficQuery(Object.fromEntries([...new URLSearchParams(href.split("?")[1]).keys()].map((k) => [k, new URLSearchParams(href.split("?")[1]).getAll(k)])));
    expect(back.consumer).toBe("acme");
    expect(back.metrics).toEqual(q.metrics);
  });
});

describe("status filter", () => {
  it("reads classes and codes, lower-cased, and drops what the API would refuse", () => {
    expect(parseTrafficQuery({ status: "4XX" }).status).toBe("4xx");
    expect(parseTrafficQuery({ status: "2xx,3xx" }).status).toBe("2xx,3xx");
    expect(parseTrafficQuery({ status: "404" }).status).toBe("404");
    for (const bad of ["4xxx", "9xx", "40", "4xx,", "abc"]) expect(parseTrafficQuery({ status: bad }).status).toBe("");
  });
  it("writes it into the page URL", () => {
    expect(trafficHref("shop", { range: "24h", env: "production", status: "2xx,3xx" })).toBe("/project/shop/traffic?range=24h&env=production&status=2xx%2C3xx");
  });
});

describe("endpoint export", () => {
  const ep = { app_id: "a1", method: "get", path: "/orders/{id}", requests: 10, client_errors: 2, server_errors: 1, error_rate: 0.3, p50_ms: 4, p95_ms: 12.5, apdex: 0.9 };
  it("names the app, uppercases the method and keeps the table's order", () => {
    const rows = endpointExportRows([ep, { ...ep, app_id: "", path: "/b", apdex: undefined }], (id) => (id === "a1" ? "Shop Orders" : id));
    expect(rows.map((r) => [r.app, r.method, r.path, r.apdex, r.total_time_ms])).toEqual([
      ["Shop Orders", "GET", "/orders/{id}", 0.9, null],
      ["", "GET", "/b", null, null],
    ]);
  });
  it("writes CSV with a header and quotes what needs it", () => {
    const csv = endpointsCsv(endpointExportRows([{ ...ep, path: '/a,"b"' }], () => "Shop"));
    expect(csv).toBe('app,method,path,requests,client_errors,server_errors,error_rate,p50_ms,p95_ms,apdex,total_time_ms\nShop,GET,"/a,""b""",10,2,1,0.3,4,12.5,0.9,\n');
  });
});

describe("tracesWindow (a Traffic row's traces)", () => {
  const now = Date.parse("2026-12-30T12:00:00.750Z");
  /** The Traces page's state for a Traffic row, as the endpoints table builds its link. */
  const traces = (q: Parameters<typeof tracesWindow>[0] & { env: string; app: string }, ep: { app_id: string; method: string; path: string }) =>
    tracesHref("shop", { ...parseTracesQuery({}, ""), ...tracesWindow(q, now), env: q.env, app: ep.app_id || q.app, method: ep.method.toUpperCase(), path: ep.path });
  /** What the Traces page reads from a link, as its page does. */
  const read = (href: string) => {
    const u = new URL(href, "http://x");
    return parseTracesQuery(Object.fromEntries(u.searchParams), "production");
  };

  it("keeps a range the Traces page knows relative", () => {
    for (const range of ["1h", "6h", "24h", "7d"] as const) expect(tracesWindow({ range }, now)).toEqual({ range, from: "", to: "" });
  });

  it("turns a short relative range into its window ending now, in whole seconds", () => {
    expect(tracesWindow(trafficRangeOf("10m"), now)).toEqual({ range: "1h", from: "2026-12-30T11:50:00Z", to: "2026-12-30T12:00:00Z" });
    expect(tracesWindow(trafficRangeOf("3h"), now)).toEqual({ range: "6h", from: "2026-12-30T09:00:00Z", to: "2026-12-30T12:00:00Z" });
  });

  it("writes seconds into a picked window Traffic took without them", () => {
    const q = parseTrafficQuery({ range: "24h", from: "2026-12-30T10:00Z", to: "2026-12-30T11:30Z" });
    expect(tracesWindow(q, now)).toEqual({ range: "24h", from: "2026-12-30T10:00:00Z", to: "2026-12-30T11:30:00Z" });
    // Traces drops a time without seconds, so the link must not carry one.
    expect(read(`/project/shop/traces?from=${q.from}&to=${q.to}`).from).toBe("");
  });

  it("keeps a window of exactly seven days, and starts a longer one seven days before its end", () => {
    expect(tracesWindow({ range: "7d", from: "2026-12-23T12:00:00Z", to: "2026-12-30T12:00:00Z" }, now)).toEqual({ range: "7d", from: "2026-12-23T12:00:00Z", to: "2026-12-30T12:00:00Z" });
    expect(tracesWindow({ range: "7d", from: "2026-12-01T00:00:00Z", to: "2026-12-30T12:00:00Z" }, now)).toEqual({ range: "7d", from: "2026-12-23T12:00:00Z", to: "2026-12-30T12:00:00Z" });
    // Fractions of a second round inwards, so the window never grows past seven days.
    expect(tracesWindow({ range: "7d", from: "2026-12-23T12:00:00.400Z", to: "2026-12-30T12:00:00.900Z" }, now)).toEqual({ range: "7d", from: "2026-12-23T12:00:01Z", to: "2026-12-30T12:00:00Z" });
  });

  it("opens the row's app, else the page's, in the page's environment, and survives the Traces parser", () => {
    const q = { ...parseTrafficQuery({ range: "10m", env: "staging" }), app: SHOP };
    const own = read(traces(q, { app_id: BILLING, method: "post", path: "/orders/{id}" }));
    expect(own).toMatchObject({ app: BILLING, env: "staging", method: "POST", path: "/orders/{id}", from: "2026-12-30T11:50:00Z", to: "2026-12-30T12:00:00Z", rows: "traces" });
    expect(read(traces(q, { app_id: "", method: "GET", path: "/orders/{id}" })).app).toBe(SHOP);
    const all = { ...parseTrafficQuery({ range: "24h" }), env: "", app: "" };
    const href = traces(all, { app_id: "", method: "GET", path: "/search" });
    expect(new URL(href, "http://x").searchParams.get("env")).toBe("all");
    expect(read(href)).toMatchObject({ app: "", env: "", range: "24h", from: "", to: "" });
  });

  it("encodes a route with spaces, braces and a query-like tail, and reads it back unchanged", () => {
    const path = "/files/{name}/a b?x=1&y=#z";
    const href = traces({ range: "24h", env: "", app: "" }, { app_id: SHOP, method: "GET", path });
    expect(href).toMatch(/^\/project\/shop\/traces\?/);
    expect(href).not.toContain(" ");
    expect(read(href).path).toBe(path);
    // A route stored without a leading slash still filters.
    expect(read(traces({ range: "24h", env: "", app: "" }, { app_id: SHOP, method: "GET", path: "api/orders" })).path).toBe("api/orders");
  });
});

describe("a request's trace link (Explore's Open trace)", () => {
  it("carries the request's timestamp as the start hint, unchanged by the URL's encoding, and picks no span", () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    for (const timestamp of ["2026-12-30T11:58:13.929Z", "2026-12-30T11:58:13Z", "2026-12-30T17:28:13.5+05:30"]) {
      const href = traceHref("shop", "4bf92f3577b34da6a3ce929d0e0e4736", { start: timestamp });
      const u = new URL(href, "http://x");
      expect(u.pathname).toBe("/project/shop/traces/4bf92f3577b34da6a3ce929d0e0e4736");
      expect(parseTraceLink(Object.fromEntries(u.searchParams), now)).toEqual({ start: timestamp, span: "" });
    }
  });
});

describe("trafficTotals", () => {
  const s = { requests: 1003, client_errors: 143, server_errors: 15, p95_ms: 132 };
  const text = (parts: { n: string; word: string }[]) => parts.map((p) => `${p.n} ${p.word}`).join(" · ");
  it("reads requests, errors, p95 and consumers", () => {
    expect(text(trafficTotals(s, 6))).toBe("1,003 requests · 1.5% errors · 132 ms p95 · 6 consumers");
  });
  it("leaves out what it cannot say", () => {
    expect(text(trafficTotals({ ...s, requests: 0 }, null))).toBe("0 requests");
    expect(text(trafficTotals({ ...s, requests: 1 }, 1))).toContain("1 request · ");
  });
  it("words the range", () => {
    expect(rangeWords({ range: "24h" })).toBe("last 24 hours");
    expect(rangeWords({ range: "24h", from: "a", to: "b" })).toBe("selected window");
  });
});
