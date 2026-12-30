import { describe, expect, it } from "vitest";
import type { EndpointTraffic, SpanSearchRow, TraceHistogramBucket, TraceRow } from "./identity";
import {
  type TraceFilterField,
  type TracesQuery,
  TRACE_FIELDS,
  bucketLabel,
  bucketName,
  droppedParams,
  clearFilters,
  consumersApi,
  durationCaption,
  endpointOptions,
  filterValue,
  fixedChoices,
  hasFilters,
  histogramParams,
  listFooter,
  listParams,
  parseTracesQuery,
  pausedFilters,
  pickBucket,
  rowHref,
  rowStatus,
  rowTitle,
  searchFooter,
  searchParams,
  selectedBuckets,
  spanDependency,
  spanRowHref,
  traceChips,
  traceStamp,
  tracesApi,
  tracesHref,
  withFilter,
} from "./traces";

const APP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const NONE: TracesQuery = { range: "24h", from: "", to: "", env: "", app: "", method: "", path: "", consumer: "", outcome: "", minMs: 0, maxMs: 0, kind: "", dep: "", spanKind: "", sort: "latest", q: "", rows: "traces", service: "", spanName: "", attrs: [] };
const FULL: TracesQuery = {
  range: "7d",
  from: "2026-12-20T10:00:00Z",
  to: "2026-12-21T10:00:00Z",
  env: "production",
  app: APP,
  method: "POST",
  path: "/v1/charges/{id}",
  consumer: "acme & co",
  outcome: "error",
  minMs: 500,
  maxMs: 1000,
  kind: "request",
  dep: "db",
  spanKind: "http",
  sort: "slowest",
  q: "SELECT 100% + more",
  rows: "traces",
  service: "",
  spanName: "",
  attrs: [],
};

/** The state a link of the page opens with. */
const reopen = (q: TracesQuery, defaultEnv = "staging") => parseTracesQuery(Object.fromEntries(new URL(tracesHref("shop", q), "http://x").searchParams), defaultEnv);

const BOUNDS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000];
const BUCKETS: TraceHistogramBucket[] = BOUNDS.map((min_ms, i) => ({ min_ms, max_ms: BOUNDS[i + 1] ?? null, traces: i }));
const on = (minMs: number, maxMs: number) => selectedBuckets({ minMs, maxMs }, BUCKETS).flatMap((v, i) => (v ? [BOUNDS[i]] : []));

describe("the URL", () => {
  it("reads back every parameter it writes", () => {
    expect(reopen(FULL)).toEqual(FULL);
    expect(reopen(NONE)).toEqual(NONE);
  });

  it("reads back each fixed value of each filter", () => {
    let seen = 0;
    for (const { field } of TRACE_FIELDS) {
      for (const { value } of fixedChoices(field) ?? []) {
        const q = withFilter(NONE, field, value);
        expect(filterValue(q, field), `${field} ${value}`).toBe(value);
        expect(reopen(q), `${field} ${value}`).toEqual(q);
        seen++;
      }
    }
    expect(seen).toBe(2 + 5 + 3 + 5 + 7);
  });

  it("defaults to 24 hours, latest first, in the default environment", () => {
    expect(parseTracesQuery({}, "production")).toEqual({ ...NONE, env: "production" });
    expect(parseTracesQuery({ env: "" }, "production")).toEqual({ ...NONE, env: "production" });
  });

  it("keeps `env=all` as every environment, in links too", () => {
    const all = parseTracesQuery({ env: "all" }, "production");
    expect(all).toEqual(NONE);
    expect(tracesHref("shop", all)).toBe("/project/shop/traces?env=all");
  });

  it("ignores each unknown or invalid value", () => {
    const bad: Record<string, string>[] = [
      { range: "30d" },
      { kind: "cron" },
      { status: "maybe" },
      { dep: "disk" },
      { span_kind: "SERVER" },
      { sort: "oldest" },
      { app: "shop" },
      { method: "GET" },
      { path: "/orders" },
      { method: "GET; DROP", path: "/orders" },
      { method: "GET", path: `/${"x".repeat(1024)}` },
      { consumer: "x".repeat(257) },
      { env: "x".repeat(65) },
      { q: "x".repeat(257) },
      { min: "-5" },
      { min: "fast" },
      { max: "-1" },
      { max: "1e3" },
    ];
    for (const params of bad) expect(parseTracesQuery(params, ""), JSON.stringify(params).slice(0, 60)).toEqual(NONE);
  });

  it("keeps an endpoint whose route has no leading slash", () => {
    const q = withFilter(NONE, "endpoint", "GET api/orders/{id}");
    expect(reopen(q)).toEqual({ ...NONE, method: "GET", path: "api/orders/{id}" });
    expect(traceChips(reopen(q)).map((c) => c.value)).toEqual(["GET api/orders/{id}"]);
  });

  it("uses the range when the window is out of order, over 7 days or has one end", () => {
    const bad = [
      { from: "2026-12-21T10:00:00Z", to: "2026-12-20T10:00:00Z" },
      { from: "2026-12-10T10:00:00Z", to: "2026-12-20T10:00:00Z" },
      { from: "2026-12-20T10:00:00Z" },
      { to: "2026-12-20T10:00:00Z" },
      { from: "yesterday", to: "today" },
      { from: "2026-12-20T10:00Z", to: "2026-12-21T10:00Z" },
      { from: "2026-02-30T00:00:00Z", to: "2026-03-03T00:00:00Z" },
    ];
    for (const w of bad) expect(parseTracesQuery({ range: "6h", ...w }, "")).toEqual({ ...NONE, range: "6h" });
  });

  it("ignores an upper end at or below the lower one", () => {
    expect(parseTracesQuery({ min: "500", max: "500" }, "")).toEqual({ ...NONE, minMs: 500 });
    expect(parseTracesQuery({ min: "500", max: "100" }, "")).toEqual({ ...NONE, minMs: 500 });
    expect(parseTracesQuery({ min: "500", max: "501" }, "")).toEqual({ ...NONE, minMs: 500, maxMs: 501 });
  });
});

describe("the API's parameters", () => {
  const time = { from: FULL.from, to: FULL.to };
  const shared = { ...time, env: "production", app: APP, status: "error", dep_kind: "db", span_kind: "http" };

  it("sends the list every filter and its order", () => {
    expect(listParams(FULL)).toEqual({ ...shared, method: "POST", path: "/v1/charges/{id}", consumer: "acme & co", kind: "request", min_duration_ms: 500, max_duration_ms: 1000, sort: "slowest", limit: 50 });
  });

  it("leaves the duration and order out for the chart", () => {
    expect(histogramParams(FULL)).toEqual({ ...shared, method: "POST", path: "/v1/charges/{id}", consumer: "acme & co", kind: "request" });
  });

  it("sends a span search only what it can use", () => {
    expect(searchParams(FULL)).toEqual({ ...shared, name: "SELECT 100% + more", sort: "slowest", limit: 100 });
  });

  it("sends nothing for what is not set, and no environment for all of them", () => {
    expect(listParams(NONE)).toEqual({ range: "24h", sort: "latest", limit: 50 });
    expect(histogramParams(NONE)).toEqual({ range: "24h" });
  });

  it("asks the page's route handlers with the page's own parameters", () => {
    expect(tracesApi("shop", NONE)).toBe("/api/projects/shop/traces?env=all");
    expect(tracesApi("shop", { ...NONE, minMs: 500 }, "timeline")).toBe("/api/projects/shop/traces/timeline?env=all&min=500");
    expect(tracesApi("shop", NONE, "", "a_b-c")).toBe("/api/projects/shop/traces?env=all&cursor=a_b-c");
    const url = new URL(consumersApi("shop", { ...FULL, from: "", to: "" }, "ac"), "http://x");
    expect([url.pathname, url.searchParams.get("field"), url.searchParams.get("search"), url.searchParams.get("range")]).toEqual(["/api/projects/shop/requests/facets", "consumer", "ac", "7d"]);
    expect(url.searchParams.getAll("filter")).toEqual(["env:eq:production", `app:eq:${APP}`]);
  });

  it("lists each endpoint once, busiest over all apps first, without idle routes", () => {
    const ep = (method: string, path: string, requests: number, discovered_only = false) => ({ method, path, requests, discovered_only }) as EndpointTraffic;
    expect(endpointOptions([ep("GET", "/a", 10), ep("post", "/b", 8), ep("POST", "/b", 7), ep("GET", "/idle", 0, true), ep("GET", "", 3)])).toEqual([
      { method: "POST", path: "/b" },
      { method: "GET", path: "/a" },
    ]);
  });
});

describe("filters", () => {
  it("pauses four of them during a span search only", () => {
    const paused = (q: TracesQuery) => traceChips(q).filter((c) => c.paused).map((c) => c.field);
    expect(pausedFilters(NONE)).toEqual([]);
    expect(paused({ ...FULL, q: "" })).toEqual([]);
    const expected: TraceFilterField[] = ["endpoint", "duration", "kind", "consumer"];
    expect(paused(FULL)).toEqual(expected);
    expect([...pausedFilters(FULL)].sort()).toEqual([...expected].sort());
  });

  it("names each filter on its chip", () => {
    expect(traceChips({ ...FULL, q: "" }).map((c) => `${c.label} ${c.op} ${c.value}`)).toEqual([
      "Endpoint = POST /v1/charges/{id}",
      "Outcome = Failed",
      "Duration = 500 ms to 1 s",
      "Type = Request",
      "Consumer = acme & co",
      "Dependency = Database",
      "Span kind = HTTP",
    ]);
    const duration = (minMs: number, maxMs: number) => traceChips({ ...NONE, minMs, maxMs }).map((c) => `${c.op} ${c.value}`);
    expect(duration(500, 0)).toEqual(["≥ 500 ms"]);
    expect(duration(0, 1)).toEqual(["< 1 ms"]);
    expect(duration(0, 0)).toEqual([]);
    expect(duration(1500, 60_000)).toEqual(["= 1.5 s to 1 min"]);
  });

  it("replaces a filter's earlier value, both ends of a duration included", () => {
    expect(withFilter({ ...NONE, minMs: 5, maxMs: 10 }, "duration", "1000")).toEqual({ ...NONE, minMs: 1000 });
    expect(withFilter({ ...NONE, method: "GET", path: "/a" }, "endpoint", "POST /b c")).toEqual({ ...NONE, method: "POST", path: "/b c" });
  });

  it("clears the chips and the app, and keeps the time, environment and order", () => {
    expect(hasFilters(FULL)).toBe(true);
    expect(clearFilters({ ...FULL, q: "" })).toEqual({ ...NONE, range: "7d", from: FULL.from, to: FULL.to, env: "production", sort: "slowest" });
    expect(hasFilters({ ...NONE, app: APP })).toBe(true);
    expect(hasFilters({ ...NONE, env: "production", range: "7d", sort: "slowest" })).toBe(false);
  });
});

describe("the duration chart", () => {
  it("captions the four kinds of filter", () => {
    const caption = (minMs: number, maxMs: number, matching: number | null = 344) => durationCaption({ minMs, maxMs }, matching, 1204);
    expect(caption(500, 0)).toBe("344 of 1,204 stored traces are 500 ms or longer");
    expect(caption(500, 1000)).toBe("344 of 1,204 stored traces took 500 ms to 1 s");
    expect(caption(0, 1)).toBe("344 of 1,204 stored traces are shorter than 1 ms");
    expect(caption(0, 0)).toBe("1,204 stored traces");
    expect(caption(500, 0, null)).toBe("1,204 stored traces");
    expect(durationCaption({ minMs: 500, maxMs: 0 }, 1, 1)).toBe("1 of 1 stored trace is 500 ms or longer");
  });

  it("labels and names the first, a middle and the last bar", () => {
    expect([BUCKETS[0], BUCKETS[9], BUCKETS[15]].map(bucketLabel)).toEqual(["<1 ms", "500 ms", "≥1 min"]);
    expect([BUCKETS[0], BUCKETS[1], BUCKETS[9], BUCKETS[15]].map(bucketName)).toEqual(["Shorter than 1 ms, 0 traces", "1 ms to 2 ms, 1 trace", "500 ms to 1 s, 9 traces", "1 min or longer, 15 traces"]);
  });

  it("filters to exactly the picked bucket, and clears it when it is picked again", () => {
    const ends = (i: number, q = NONE) => {
      const { minMs, maxMs } = pickBucket(q, BUCKETS, i);
      return [minMs, maxMs];
    };
    expect(ends(0)).toEqual([0, 1]);
    expect(ends(9)).toEqual([500, 1000]);
    expect(ends(15)).toEqual([60_000, 0]);
    for (const i of [0, 9, 15]) expect(ends(i, pickBucket(NONE, BUCKETS, i))).toEqual([0, 0]);
    // One of several selected bars narrows to that bar.
    expect(ends(10, { ...NONE, minMs: 500 })).toEqual([1000, 2000]);
  });

  it("highlights every bucket the filter overlaps", () => {
    expect(on(0, 0)).toEqual([]);
    expect(on(500, 1000)).toEqual([500]);
    expect(on(600, 1500)).toEqual([500, 1000]);
    expect(on(5000, 0)).toEqual([5000, 10_000, 30_000, 60_000]);
    expect(on(0, 2)).toEqual([0, 1]);
  });
});

describe("rows", () => {
  const row = (r: Partial<TraceRow>): TraceRow =>
    ({ trace_id: TRACE, start: "2026-12-27T14:58:13.250Z", duration_ms: 1000, spans: 1, errors: 0, has_root: true, root_name: "", root_status_code: 0, method: "", path: "", consumer_id: "", environment: "", services: [], db_calls: 0, db_ms: 0, http_calls: 0, http_ms: 0, ...r });

  it("names a request, a job, an unattributed trace and one without a root span", () => {
    expect(rowTitle(row({ kind: "request", method: "POST", path: "/v1/charges", root_name: "handler" }))).toBe("POST /v1/charges");
    expect(rowTitle(row({ kind: "job", job_name: "send-invoices", root_name: "job.run" }))).toBe("send-invoices");
    expect(rowTitle(row({ kind: "unattributed", root_name: "poll queue" }))).toBe("poll queue");
    expect(rowTitle(row({ has_root: false }))).toBe("Unnamed trace");
  });

  it("shows the HTTP status, else whether a span failed", () => {
    const status = (root_status_code: number, errors = 0) => rowStatus(row({ root_status_code, errors }));
    expect(status(200, 2)).toEqual({ text: "200", tone: "neutral" });
    expect(status(422)).toEqual({ text: "422", tone: "warn" });
    expect(status(503)).toEqual({ text: "503", tone: "error" });
    expect(status(0, 1)).toEqual({ text: "Error", tone: "error" });
    expect(status(0)).toEqual({ text: "–", tone: "none" });
  });

  it("links with the start time only when the trace is shorter than a day", () => {
    const start = (duration_ms: number) => new URL(rowHref("shop", row({ duration_ms })), "http://x").searchParams.get("start");
    expect(start(1000)).toBe("2026-12-27T14:58:13.250Z");
    expect(start(86_399_999)).toBe("2026-12-27T14:58:13.250Z");
    expect(start(86_400_000)).toBeNull();
  });

  it("links a search row to its matching span", () => {
    const url = new URL(spanRowHref("shop", { trace_id: TRACE, span_id: "00f067aa0ba902b7", first: "2026-12-27T14:58:13Z" } as SpanSearchRow), "http://x");
    expect(url.pathname).toBe(`/project/shop/traces/${TRACE}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: "2026-12-27T14:58:13Z", span: "00f067aa0ba902b7" });
  });

  it("names a dependency by system and target", () => {
    expect(spanDependency({ dep_system: "postgresql", dep_target: "payments" })).toBe("postgresql / payments");
    expect(spanDependency({ dep_system: "redis", dep_target: "" })).toBe("redis");
    expect(spanDependency({ dep_system: "", dep_target: "" })).toBe("");
  });

  it("stamps the start in the person's time zone, across midnight", () => {
    expect(traceStamp("2026-12-27T14:58:13Z", "UTC")).toBe("27 Dec 14:58:13");
    expect(traceStamp("2026-12-27T20:00:05Z", "Asia/Kolkata")).toBe("28 Dec 01:30:05");
    expect(traceStamp("2027-01-01T02:00:00Z", "America/New_York")).toBe("31 Dec 21:00:00");
    expect(traceStamp("not a time", "UTC")).toBe("–");
  });

  it("counts the rows in the footers", () => {
    expect(listFooter(50, 344)).toBe("Showing 50 of 344 stored traces");
    expect(searchFooter(7, false)).toBe("7 traces with a matching stored span");
    expect(searchFooter(1, false)).toBe("1 trace with a matching stored span");
    expect(searchFooter(100, true)).toBe("Showing 100 traces with a matching stored span. More match, so narrow the search or the time range.");
  });
});

describe("droppedParams", () => {
  const read = (s: string) => droppedParams(new URLSearchParams(s), parseTracesQuery(Object.fromEntries(new URLSearchParams(s)), "production"));
  it("names the filters a link had that could not be read", () => {
    expect(read("env=all&status=nope&method=POST")).toEqual(["method=POST", "status=nope"]);
  });
  it("leaves out the defaults and the filters that were read", () => {
    expect(read("env=all&range=24h&sort=latest&consumer=acme")).toEqual([]);
  });
});
