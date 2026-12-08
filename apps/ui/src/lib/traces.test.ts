import { describe, expect, it } from "vitest";
import { formatLatency } from "./traffic";
import {
  containsParams,
  endpointRows,
  endpointTracesHref,
  depKey,
  depName,
  filterChips,
  hasListFilter,
  histogramBars,
  searchFields, isNPlusOne, isTraceId, leadRequest, listParams, parseDepKey, parseTracesQuery, perRequestText, scopeParams, shareText, traceBreakdown, traceHref, traceName, tracesHref,
} from "./traces";

describe("parseTracesQuery", () => {
  it("defaults to the latest traces of the last 24 hours", () => {
    const q = parseTracesQuery({});
    expect(q).toMatchObject({ range: "24h", tab: "traces", status: "", min: 0, sort: "latest", kind: "", dep: "" });
  });

  it("reads the filters and drops what it does not know", () => {
    const q = parseTracesQuery({ status: "error", min: "500.9", sort: "slowest", consumer: " acme ", kind: "nope", tab: "x" });
    expect(q).toMatchObject({ status: "error", min: 500, sort: "slowest", consumer: "acme", kind: "", tab: "traces" });
    expect(parseTracesQuery({ status: "boom", min: "-1" })).toMatchObject({ status: "", min: 0 });
  });

  it("keeps a dependency only when its key parses", () => {
    const key = depKey({ kind: "db", system: "postgresql", target: "orders|eu", operation: "SELECT" });
    expect(parseTracesQuery({ tab: "dependencies", kind: "db", dep: key })).toMatchObject({ tab: "dependencies", kind: "db", dep: key });
    expect(parseTracesQuery({ tab: "dependencies", dep: "db|x" }).dep).toBe("");
  });
});

describe("tracesHref", () => {
  it("round-trips the state", () => {
    const q = parseTracesQuery({ range: "6h", env: "production", status: "error", min: "1000", sort: "slowest", method: "get", path: "/orders/{id}" });
    const url = new URL(tracesHref("shop", q), "http://x");
    expect(url.pathname).toBe("/project/shop/traces");
    expect(parseTracesQuery(Object.fromEntries(url.searchParams))).toEqual(q);
  });

  it("carries each tab's own filters only", () => {
    const dep = depKey({ kind: "http", system: "http", target: "api.stripe.com", operation: "POST" });
    const href = tracesHref("shop", { range: "24h", tab: "dependencies", kind: "http", dep, status: "error", min: 500 });
    expect(href).toContain("tab=dependencies");
    expect(href).toContain("kind=http");
    expect(href).not.toContain("status=");
    expect(tracesHref("shop", { range: "24h", tab: "traces", kind: "http", dep })).toBe("/project/shop/traces?range=24h");
  });

  it("builds a trace's page", () => {
    expect(traceHref("shop", "4bf9")).toBe("/project/shop/traces/4bf9");
  });
});

describe("api params", () => {
  it("leaves empty filters out", () => {
    const q = parseTracesQuery({ range: "1h" });
    expect(scopeParams(q)).toEqual({ range: "1h" });
    expect(listParams(q)).toEqual({ sort: "latest" });
  });

  it("sends the ones set", () => {
    const q = parseTracesQuery({ env: "staging", method: "POST", path: "/pay", consumer: "acme", status: "ok", min: "100" });
    expect(scopeParams(q)).toEqual({ range: "24h", env: "staging", method: "POST", path: "/pay" });
    expect(listParams(q)).toEqual({ consumer: "acme", status: "ok", min_duration_ms: 100, sort: "latest" });
  });
});

describe("copy", () => {
  it("names a trace by its endpoint, root span or id", () => {
    expect(traceName({ method: "GET", path: "/orders", root_name: "x", trace_id: "t" })).toBe("GET /orders");
    expect(traceName({ method: "", path: "", root_name: "nightly-job", trace_id: "t" })).toBe("nightly-job");
    expect(traceName({ method: "", path: "", root_name: "", trace_id: "t1" })).toBe("t1");
  });

  it("says where a trace's time went", () => {
    expect(traceBreakdown({ db_calls: 12, db_ms: 340, http_calls: 1, http_ms: 1200 }, formatLatency)).toBe("12 queries 340 ms · 1 call 1.20 s");
    expect(traceBreakdown({ db_calls: 0, db_ms: 0, http_calls: 0, http_ms: 0 }, formatLatency)).toBe("");
  });

  it("names a dependency", () => {
    expect(depName({ kind: "db", system: "postgresql", target: "orders", operation: "SELECT" })).toBe("SELECT postgresql orders");
    expect(depName({ kind: "http", system: "http", target: "api.stripe.com", operation: "POST" })).toBe("POST api.stripe.com");
    expect(depName({ kind: "other", system: "", target: "", operation: "" })).toBe("Other");
  });

  it("round-trips a dependency key", () => {
    const d = { kind: "queue" as const, system: "kafka", target: "a|b c", operation: "" };
    expect(parseDepKey(depKey(d))).toEqual(d);
    expect(parseDepKey("%E0%A4%A|a|b|c")).toBeNull();
    expect(parseDepKey("nope|a|b|c")).toBeNull();
  });

  it("flags a likely N+1 from ten calls a request", () => {
    expect(isNPlusOne({ calls_per_request: 9.9 })).toBe(false);
    expect(isNPlusOne({ calls_per_request: 10 })).toBe(true);
  });

  it("formats shares and calls per request", () => {
    expect(shareText(null)).toBe("–");
    expect(shareText(0.004)).toBe("<1%");
    expect(shareText(0.426)).toBe("43%");
    expect(perRequestText(1)).toBe("1");
    expect(perRequestText(2.34)).toBe("2.3");
    expect(perRequestText(41.6)).toBe("42");
  });

  it("offers the endpoint and consumer filters as chips", () => {
    const q = parseTracesQuery({ method: "GET", path: "/orders", consumer: "acme" });
    expect(filterChips("shop", q).map((c) => c.label)).toEqual(["GET /orders", "Consumer acme"]);
    expect(filterChips("shop", { ...q, tab: "dependencies" }).map((c) => c.key)).toEqual(["endpoint"]);
  });

  it("checks trace ids and picks the lead request", () => {
    expect(isTraceId("4bf92f3577b34da6a3ce929d0e0e4736")).toBe(true);
    expect(isTraceId("4BF92F3577B34DA6A3CE929D0E0E4736")).toBe(false);
    expect(isTraceId("a/b")).toBe(false);
    expect(leadRequest(null)).toBeNull();
    expect(leadRequest([{ id: "1" }, { id: "2" }] as never)?.id).toBe("1");
  });
});

describe("finding traces", () => {
  it("round-trips what a trace must contain, the duration bucket, AI and the span search", () => {
    const q = parseTracesQuery({ span_kind: "client", dep_kind: "db", dep_system: "postgresql", dep_target: "shop", ai: "1", min: "50", max: "100", span: " SELECT orders " });
    expect(q).toMatchObject({ spanKind: "client", depKind: "db", depSystem: "postgresql", depTarget: "shop", ai: true, min: 50, max: 100, span: "SELECT orders" });
    const url = new URL(tracesHref("shop", q), "http://x");
    expect(parseTracesQuery(Object.fromEntries(url.searchParams))).toEqual(q);
    // None of it rides along to Dependencies.
    expect(tracesHref("shop", { ...q, tab: "dependencies" })).toBe("/project/shop/traces?range=24h&env=all&tab=dependencies");
  });

  it("drops what it does not know and an upper bound that is not above the lower one", () => {
    expect(parseTracesQuery({ dep_kind: "nope", ai: "true", min: "100", max: "100", span: "x".repeat(257) })).toMatchObject({ depKind: "", ai: false, min: 100, max: 0, span: "" });
    expect(parseTracesQuery({ max: "1" })).toMatchObject({ min: 0, max: 1 });
  });

  it("sends the filters to the API by its names", () => {
    const q = parseTracesQuery({ dep_kind: "db", dep_system: "postgresql", ai: "1", min: "50", max: "100", span_kind: "client" });
    expect(listParams(q)).toEqual({ min_duration_ms: 50, max_duration_ms: 100, span_kind: "client", dep_kind: "db", dep_system: "postgresql", has_ai: true, sort: "latest" });
    expect(containsParams(q)).toEqual({ span_kind: "client", dep_kind: "db", dep_system: "postgresql" });
    expect(containsParams(parseTracesQuery({}))).toEqual({});
  });

  it("knows when the list is filtered", () => {
    expect(hasListFilter(parseTracesQuery({ env: "production", sort: "slowest" }))).toBe(false);
    for (const p of [{ ai: "1" }, { dep_kind: "db" }, { max: "5" }, { span_kind: "server" }, { dep_target: "shop" }]) expect(hasListFilter(parseTracesQuery(p))).toBe(true);
  });

  it("offers the filters the sidebar does not show as chips", () => {
    const q = parseTracesQuery({ dep_kind: "db", dep_system: "postgresql", dep_target: "shop", min: "50", max: "100", span: "orders", span_kind: "client" });
    const chips = filterChips("shop", q, formatLatency);
    expect(chips.map((c) => c.label)).toEqual(["Span name contains orders", "Has a client span", "Calls Database postgresql shop", `Duration ${formatLatency(50)} to ${formatLatency(100)}`]);
    const by = Object.fromEntries(chips.map((c) => [c.key, c.href]));
    expect(by.span).not.toContain("span=");
    expect(by.contains).toContain("dep_kind=db");
    expect(by.contains).not.toContain("dep_system");
    expect(by.duration).not.toMatch(/min=|max=/);
    // A dependency kind alone, AI and a lower bound alone are sidebar values, not chips.
    expect(filterChips("shop", parseTracesQuery({ dep_kind: "db", ai: "1", min: "100" }))).toEqual([]);
  });

  it("keeps the page's state in the span search form", () => {
    const q = parseTracesQuery({ range: "6h", env: "production", dep_kind: "db", span: "orders" });
    expect(searchFields("shop", q)).toEqual([
      ["range", "6h"],
      ["env", "production"],
      ["dep_kind", "db"],
    ]);
  });
});

describe("histogramBars", () => {
  const h = (counts: number[]) => {
    const bounds = [0, 1, 2, 5, 10];
    return { total: counts.reduce((a, b) => a + b, 0), buckets: counts.map((traces, i) => ({ min_ms: bounds[i], max_ms: i + 1 < bounds.length ? bounds[i + 1] : null, traces })) };
  };
  const none = { min: 0, max: 0 };
  const ms = (n: number) => `${n} ms`;

  it("draws nothing without a stored trace or without an answer", () => {
    expect(histogramBars(h([0, 0, 0, 0, 0]), none, ms)).toEqual([]);
    expect(histogramBars(null, none, ms)).toEqual([]);
  });

  it("trims the empty buckets at both ends and keeps the ones between", () => {
    const bars = histogramBars(h([0, 4, 0, 2, 0]), none, ms);
    expect(bars.map((b) => [b.min, b.max, b.traces, b.share, b.label])).toEqual([
      [1, 2, 4, 1, "1 ms to 2 ms"],
      [2, 5, 0, 0, "2 ms to 5 ms"],
      [5, 10, 2, 0.5, "5 ms to 10 ms"],
    ]);
    expect(bars.some((b) => b.on)).toBe(false);
  });

  it("marks the bucket the URL selects, the open-ended last one too", () => {
    expect(histogramBars(h([0, 4, 0, 2, 0]), { min: 5, max: 10 }, ms).map((b) => b.on)).toEqual([false, false, true]);
    const last = histogramBars(h([0, 4, 0, 2, 0]), { min: 10, max: 0 }, ms);
    expect(last.at(-1)).toMatchObject({ min: 10, max: 0, traces: 0, on: true, label: "10 ms or more" });
    // The first bucket starts at zero: its lower bound is not a filter, its upper one is.
    expect(histogramBars(h([3, 0, 0, 0, 0]), { min: 0, max: 1 }, ms)[0].on).toBe(true);
    // A lower bound from the sidebar is not a bucket.
    expect(histogramBars(h([0, 4, 0, 2, 0]), { min: 5, max: 0 }, ms).some((b) => b.on)).toBe(false);
  });
});

import { DEFAULT_SPAN_SORT, SPAN_STATS_LIMIT, hasSpanFilter, spanKinds, spanQueryFields, spanStatsParams, spanTracesHref } from "./traces";

describe("the Spans tab", () => {
  it("reads its tab, name search, kind and order from the URL", () => {
    const q = parseTracesQuery({ tab: "spans", q: " select ", span_kind: "db", sort: "p95_ms" });
    expect(q).toMatchObject({ tab: "spans", spanQuery: "select", spanKind: "db", spanSort: "p95_ms", sort: "latest" });
    expect(parseTracesQuery({ tab: "spans" })).toMatchObject({ spanQuery: "", spanSort: DEFAULT_SPAN_SORT });
    expect(parseTracesQuery({ tab: "spans", sort: "slowest", q: "x".repeat(257) })).toMatchObject({ spanSort: DEFAULT_SPAN_SORT, spanQuery: "" });
  });

  it("round-trips its state and leaves the default order out", () => {
    const q = parseTracesQuery({ range: "6h", env: "production", tab: "spans", q: "SELECT orders", span_kind: "db", sort: "estimated_count", method: "get", path: "/orders/{id}" });
    const url = new URL(tracesHref("shop", q), "http://x");
    expect(parseTracesQuery(Object.fromEntries(url.searchParams))).toEqual(q);
    expect(tracesHref("shop", { range: "24h", tab: "spans", spanSort: DEFAULT_SPAN_SORT })).toBe("/project/shop/traces?range=24h&tab=spans");
  });

  it("carries its own filters only", () => {
    const href = tracesHref("shop", { range: "24h", tab: "spans", spanQuery: "GET", status: "error", span: "x", kind: "http", sort: "slowest" });
    expect(href).toContain("q=GET");
    expect(href).not.toContain("status=");
    expect(href).not.toContain("span=");
    expect(href).not.toContain("kind=http");
    expect(href).not.toContain("sort=");
    // The Traces tab does not carry the name filter or the order of the Spans tab.
    expect(tracesHref("shop", { range: "24h", tab: "traces", spanQuery: "GET", spanSort: "p95_ms" })).toBe("/project/shop/traces?range=24h");
  });

  it("asks the API for the page's scope, its filters and its order", () => {
    const app = "0190a1b2-0000-7000-8000-000000000001";
    const q = parseTracesQuery({ range: "1h", env: "production", app, tab: "spans", q: "orders", span_kind: "db", sort: "p95_ms", method: "get", path: "/orders" });
    expect(spanStatsParams(q)).toEqual({ range: "1h", env: "production", app, method: "GET", path: "/orders", kind: "db", q: "orders", sort: "p95_ms", limit: SPAN_STATS_LIMIT });
    expect(spanStatsParams(parseTracesQuery({ range: "1h", tab: "spans" }))).toEqual({ range: "1h", sort: "estimated_total_ms", limit: SPAN_STATS_LIMIT });
  });

  it("knows when it is narrowed", () => {
    expect(hasSpanFilter(parseTracesQuery({ tab: "spans", sort: "p95_ms" }))).toBe(false);
    expect(hasSpanFilter(parseTracesQuery({ tab: "spans", q: "x" }))).toBe(true);
    expect(hasSpanFilter(parseTracesQuery({ tab: "spans", span_kind: "db" }))).toBe(true);
    expect(hasSpanFilter(parseTracesQuery({ tab: "spans", path: "/orders" }))).toBe(true);
  });

  it("keeps the URL state in the name search form, but the name", () => {
    const q = parseTracesQuery({ range: "6h", tab: "spans", q: "orders", span_kind: "db", sort: "p95_ms" });
    expect(Object.fromEntries(spanQueryFields("shop", q))).toEqual({ range: "6h", env: "all", tab: "spans", span_kind: "db", sort: "p95_ms" });
  });

  it("opens the span search for a row's name and kind", () => {
    const q = parseTracesQuery({ range: "6h", tab: "spans", q: "ord", sort: "p95_ms" });
    const href = spanTracesHref("shop", q, { name: "SELECT orders", kind: "db" });
    const back = parseTracesQuery(Object.fromEntries(new URL(href ?? "", "http://x").searchParams));
    expect(back).toMatchObject({ tab: "traces", range: "6h", span: "SELECT orders", spanKind: "db", sort: "slowest", spanQuery: "" });
  });

  it("opens nothing for a name the search cannot take", () => {
    const q = parseTracesQuery({ tab: "spans" });
    expect(spanTracesHref("shop", q, { name: "", kind: "db" })).toBeNull();
    expect(spanTracesHref("shop", q, { name: "x".repeat(257), kind: "db" })).toBeNull();
    expect(spanTracesHref("shop", q, { name: "GET /", kind: "k".repeat(33) })).not.toContain("span_kind");
  });

  it("offers the kinds of the listed spans and the one in use", () => {
    expect(spanKinds([{ kind: "server" }, { kind: "db" }, { kind: "db" }, { kind: "" }], "")).toEqual(["db", "server"]);
    expect(spanKinds([{ kind: "db" }], "http")).toEqual(["db", "http"]);
    expect(spanKinds(null, "")).toEqual([]);
  });
});

describe("endpointRows", () => {
  const q = parseTracesQuery({ range: "7d", env: "production", tab: "dependencies", dep: "db|postgresql|orders|SELECT" });
  const eps = [
    { method: "get", path: "/orders/{id}", requests: 10 },
    { method: "POST", path: "/orders", requests: 40 },
    { method: "GET", path: "/orders/{id}", requests: 5 },
  ];

  it("lists one row per method and route, busiest first, summed across apps", () => {
    const rows = endpointRows("shop", q, eps);
    expect(rows.map((r) => [r.label, r.count, r.on])).toEqual([
      ["POST /orders", 40, false],
      ["GET /orders/{id}", 15, false],
    ]);
  });

  it("links to the endpoint in the same tab and scope, closing the open dependency", () => {
    const [row] = endpointRows("shop", q, eps);
    const url = new URL(row.href, "http://x");
    expect(url.pathname).toBe("/project/shop/traces");
    expect(Object.fromEntries(url.searchParams)).toEqual({ range: "7d", env: "production", tab: "dependencies", method: "POST", path: "/orders" });
    expect(row.only).toBe(row.href);
  });

  it("ticks the endpoint in the URL, lets it go on a second pick, and lists it without traffic", () => {
    const rows = endpointRows("shop", { ...q, method: "post", path: "/orders" }, eps);
    expect(rows[0]).toMatchObject({ label: "POST /orders", on: true });
    expect(endpointRows("shop", { ...q, method: "GET", path: "/orders/{id}" }, eps).map((r) => r.label)).toEqual(["GET /orders/{id}", "POST /orders"]);
    expect(new URL(rows[0].href, "http://x").searchParams.has("path")).toBe(false);
    const gone = endpointRows("shop", { ...q, method: "DELETE", path: "/orders/{id}" }, eps);
    expect(gone[0]).toMatchObject({ label: "DELETE /orders/{id}", count: 0, on: true });
  });

  it("is empty without endpoints or a filter", () => {
    expect(endpointRows("shop", q, null)).toEqual([]);
  });
});

describe("endpointTracesHref", () => {
  it("opens the endpoint's traces in the scope it is given", () => {
    const url = new URL(endpointTracesHref("shop", { method: "get", path: "/orders/{id}" }, { range: "7d", env: "production", app: "a1" }), "http://x");
    expect(Object.fromEntries(url.searchParams)).toEqual({ range: "7d", env: "production", app: "a1", method: "GET", path: "/orders/{id}" });
  });
});
