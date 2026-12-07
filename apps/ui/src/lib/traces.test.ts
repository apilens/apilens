import { describe, expect, it } from "vitest";
import { formatLatency } from "./traffic";
import { depKey, depName, filterChips, isNPlusOne, isTraceId, leadRequest, listParams, parseDepKey, parseTracesQuery, perRequestText, scopeParams, shareText, traceBreakdown, traceHref, traceName, tracesHref } from "./traces";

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
