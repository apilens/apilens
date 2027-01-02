import { describe, expect, it } from "vitest";
import {
  type DependenciesQuery,
  type DependencyId,
  callDuration,
  callHref,
  callTime,
  callTitle,
  calledBy,
  callsKey,
  chartLayers,
  clearFacets,
  clearFilters,
  closeDrawer,
  dependenciesApi,
  dependenciesHref,
  dependenciesSearch,
  dependencyName,
  dependencyTitle,
  explorerQuery,
  facetsSet,
  filterRows,
  footerText,
  hasFilters,
  isGrouped,
  mixesOperations,
  noMatch,
  ownCodeMs,
  ownCodeShare,
  ownCodeShareOf,
  parseDependenciesQuery,
  scopeKey,
  shareText,
  shownKinds,
  sortRows,
  detailApi,
  clearRowFilters,
  rowsFiltered,
  timeSpent,
  timelineOf,
  viewKey,
  wider,
} from "./dependencies";
import type { DependencyKind, DependencyRow } from "./identity";
import { traceHref } from "./routes";
import { hasFilters as hasTraceFilters } from "./traces";

const APP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const KINDS: DependencyKind[] = ["db", "http", "cache", "queue", "other"];
const id = (kind: DependencyKind, system: string, target = "", operation = ""): DependencyId => ({ kind, system, target, operation });
const STRIPE = id("http", "http", "api.stripe.com", "POST");
const PAYMENTS = id("db", "postgresql", "payments", "SELECT");
const parse = (url: Record<string, string>, env = "production") => parseDependenciesQuery(url, env);
/** `q` written to a URL and read again. */
const again = (q: DependenciesQuery) => parse(Object.fromEntries(new URLSearchParams(dependenciesSearch(q))), "elsewhere");
const BASE = parse({});
const total = (kind: DependencyKind, total_ms: number, calls = 1) => ({ kind, calls, errors: 0, total_ms });

describe("URL state", () => {
  it("1. reads back every parameter it writes, with each kind", () => {
    for (const kind of KINDS) {
      const url = {
        range: "7d", from: "2026-12-26T10:00:00Z", to: "2026-12-27T10:00:00Z", env: "staging", app: APP, method: "POST", path: "/v1/charges",
        dep: kind, failed_only: "1", system: "kafka", target: "orders", op: "PUBLISH", order: "p95", tab: "apps", sel_kind: kind, sel_system: "kafka", sel_target: "orders", sel_op: "PUBLISH", calls: "latest", failed: "1",
      };
      const q = parse(url);
      expect(q).toEqual({
        range: "7d", from: url.from, to: url.to, env: "staging", app: APP, method: "POST", path: "/v1/charges",
        dep: kind, open: id(kind, "kafka", "orders", "PUBLISH"), sort: "latest", failed: true, failedOnly: true, system: "kafka", target: "orders", operation: "PUBLISH", order: "p95", tab: "apps",
      });
      expect(Object.fromEntries(new URLSearchParams(dependenciesSearch(q)))).toEqual(url);
      expect(again(q)).toEqual(q);
    }
  });

  it("2. reads the default environment, and all of them for env=all", () => {
    expect(BASE).toEqual({ range: "24h", from: "", to: "", env: "production", app: "", method: "", path: "", dep: "", open: null, sort: "slowest", failed: false, failedOnly: false, system: "", target: "", operation: "", order: "total", tab: "overview" });
    const all = parse({ env: "all" });
    expect(all).toEqual({ ...BASE, env: "" });
    expect(dependenciesHref("shop", all)).toBe("/project/shop/dependencies?env=all");
    expect(dependenciesHref("shop", BASE)).toBe("/project/shop/dependencies?env=production");
  });

  it("3. ignores what it does not know, and half of a pair", () => {
    const open = { sel_kind: "db", sel_system: "postgresql" };
    expect(parse({ dep: "files", range: "30d" })).toEqual(BASE);
    expect(parse({ method: "GET" })).toEqual(BASE);
    expect(parse({ path: "/v1/charges" })).toEqual(BASE);
    expect(parse({ ...open, calls: "fastest", failed: "yes" })).toEqual({ ...BASE, open: id("db", "postgresql") });
    for (const bad of [
      { ...open, sel_kind: "files" },
      { sel_system: "postgresql" },
      { sel_kind: "db" },
      { ...open, sel_system: "s".repeat(65) },
      { ...open, sel_target: "t".repeat(256) },
      { ...open, sel_op: "O".repeat(33) },
    ] as Record<string, string>[]) {
      expect(parse({ ...bad, calls: "latest", failed: "1" }), JSON.stringify(bad)).toEqual(BASE);
    }
    // The longest ones, counted in characters.
    expect(parse({ sel_kind: "db", sel_system: "s".repeat(64), sel_target: "😀".repeat(255), sel_op: "O".repeat(32) }).open).not.toBeNull();
  });

  it("4. opens nothing of another kind than the filter's", () => {
    const url = { sel_kind: "http", sel_system: "http", sel_target: "api.stripe.com", calls: "latest" };
    expect(parse({ ...url, dep: "db" })).toEqual({ ...BASE, dep: "db" });
    expect(parse({ ...url, dep: "http" }).open).toEqual(id("http", "http", "api.stripe.com"));
  });

  it("5. keeps empty names and special characters", () => {
    for (const open of [id("db", "sqlite"), id("db", "postgresql", "", "SELECT"), id("db", "mysql", "a & b + c = d ", "")]) {
      const q = { ...BASE, open };
      expect(again(q)).toEqual(q);
      expect(dependenciesSearch(q).includes("sel_target")).toBe(open.target !== "");
      expect(dependenciesSearch(q).includes("sel_op")).toBe(open.operation !== "");
    }
  });

  it("6. names each part by what it depends on", () => {
    const keys = (q: DependenciesQuery) => [scopeKey("shop", q), viewKey("shop", q), callsKey("shop", q)];
    const q: DependenciesQuery = { ...BASE, open: STRIPE };
    const base = keys(q);
    /** Which of the summary, the table and the calls a change reads again. */
    const changed = (next: Partial<DependenciesQuery>) => keys({ ...q, ...next }).map((k, i) => k !== base[i]);
    expect(changed({ dep: "http" })).toEqual([false, true, false]);
    expect(changed({ open: PAYMENTS })).toEqual([false, false, true]);
    expect(changed({ sort: "latest" })).toEqual([false, false, true]);
    expect(changed({ failed: true })).toEqual([false, false, true]);
    for (const next of [{ range: "7d" }, { env: "" }, { app: APP }, { method: "GET", path: "/" }] as Partial<DependenciesQuery>[]) expect(changed(next)).toEqual([true, true, true]);
    expect(callsKey("shop", BASE)).toBe("");
    // Without a kind, the table is the summary too.
    expect(base[0]).toBe(base[1]);
  });

  it("7. gives the explorer its time, environment and app only", () => {
    const q = parse({ range: "6h", from: "2026-12-26T10:00:00Z", to: "2026-12-26T11:00:00Z", env: "staging", app: APP, method: "GET", path: "/", dep: "db" });
    const t = explorerQuery(q);
    expect(t).toMatchObject({ range: "6h", from: q.from, to: q.to, env: "staging", app: APP, method: "", path: "", dep: "", sort: "latest", q: "" });
    expect(hasTraceFilters({ ...t, app: "" })).toBe(false);
  });

  it("asks the route handlers for the state each part shows", () => {
    const q: DependenciesQuery = { ...BASE, dep: "http", open: STRIPE, sort: "latest" };
    expect(dependenciesApi("shop", q)).toBe("/api/projects/shop/dependencies?env=production&dep=http");
    expect(dependenciesApi("shop", q, "summary")).toBe("/api/projects/shop/dependencies?env=production&dep=http&part=summary");
    expect(dependenciesApi("shop", q, "calls")).toBe(`/api/projects/shop/dependencies/calls${dependenciesSearch(q)}`);
  });

  it("clears its filters and its drawer", () => {
    const q: DependenciesQuery = { ...BASE, range: "7d", app: APP, method: "GET", path: "/", dep: "http", open: STRIPE, sort: "latest", failed: true };
    expect(closeDrawer(q)).toEqual({ ...q, open: null, sort: "slowest", failed: false });
    expect(clearFilters(q)).toEqual({ ...BASE, range: "7d" });
    expect([BASE, { ...BASE, app: APP }, { ...BASE, method: "GET", path: "/" }, { ...BASE, dep: "db" as const }, { ...BASE, open: STRIPE }].map(hasFilters)).toEqual([false, true, true, true, false]);
  });
});

describe("labels", () => {
  it("8. leaves own code what the calls do not explain", () => {
    const d = { request_ms: 1000, kinds: [total("db", 300), total("http", 200), total("other", 100)] };
    expect([ownCodeMs(d), ownCodeShare(d)]).toEqual([400, 0.4]);
    expect(shareText(ownCodeShare(d), 0)).toBe("40%");
    const parallel = { request_ms: 1000, kinds: [total("http", 1500)] };
    expect([ownCodeMs(parallel), ownCodeShare(parallel)]).toEqual([0, 0]);
    const none = { request_ms: 0, kinds: [] };
    expect([ownCodeMs(none), shareText(ownCodeShare(none), 0)]).toEqual([0, "–"]);
    // Calls that ran at the same time can take more than all of it.
    expect([shareText(0.161), shareText(1.5), shareText(null)]).toEqual(["16.1%", "150.0%", "–"]);
  });

  it("9. names a dependency", () => {
    expect(dependencyName(PAYMENTS)).toBe("postgresql · payments");
    expect(dependencyName(STRIPE)).toBe("api.stripe.com");
    expect(dependencyName(id("db", "sqlite", "", "SELECT"))).toBe("sqlite");
    expect(dependencyName(id("http", "http", "", "GET"))).toBe("HTTP");
    expect(dependencyName(id("queue", "unknown", "orders", "PUBLISH"))).toBe("unknown · orders");
    expect(KINDS.map((k) => dependencyName(id(k, "other")))).toEqual(["Other database calls", "Other HTTP calls", "Other cache calls", "Other queue calls", "Other calls"]);
    expect([id("db", "other"), id("db", "other", "x"), id("db", "other", "", "GET"), id("db", "redis")].map(isGrouped)).toEqual([true, false, false, false]);
    expect([STRIPE, PAYMENTS, id("db", "other")].map(dependencyTitle)).toEqual(["POST api.stripe.com", "SELECT postgresql · payments", "Other database calls"]);
  });

  it("knows when calls without an operation come with others", () => {
    const bare = id("db", "postgresql", "payments");
    expect(mixesOperations(bare, [bare, PAYMENTS])).toBe(true);
    expect(mixesOperations(bare, [bare, id("db", "postgresql", "ledger", "SELECT"), id("cache", "postgresql", "payments", "GET")])).toBe(false);
    expect(mixesOperations(PAYMENTS, [bare, PAYMENTS])).toBe(false);
  });

  it("names Other only when it has calls or is picked", () => {
    const labels = (...a: Parameters<typeof shownKinds>) => shownKinds(...a).map((k) => k.label);
    const four = ["Databases", "HTTP", "Caches", "Queues"];
    expect(labels([total("db", 5)], "")).toEqual(four);
    expect(labels([total("other", 0, 0)], "")).toEqual(four);
    expect(labels([total("other", 5)], "")).toEqual([...four, "Other"]);
    expect(labels([], "other")).toEqual([...four, "Other"]);
  });

  it("10. writes a total", () => {
    expect([0, 0.9, 9990, 10_000, 59_600, 60_000, 3_599_600, 3_600_000, 93_600_000].map(timeSpent)).toEqual(["0 ms", "0.9 ms", "9.99 s", "10 s", "1m 0s", "1m 0s", "1h 0m", "1h 0m", "26h 0m"]);
    // The frame's own, and either side of the change to whole seconds.
    expect([36_000, 132_000, 18_720_000, 9994, 9995].map(timeSpent)).toEqual(["36 s", "2m 12s", "5h 12m", "9.99 s", "10 s"]);
  });

  it("11. writes how long a call took", () => {
    expect([0, 0.04, 0.9, 1.1, 9, 9.96, 14, 4210].map(callDuration)).toEqual(["0 ms", "<0.1 ms", "0.9 ms", "1.1 ms", "9 ms", "10 ms", "14 ms", "4.21 s"]);
  });

  it("12. titles a call without what a URL can hide", () => {
    const title = (attributes: Record<string, string> | null, open = STRIPE, name = "POST") => callTitle({ name, attributes }, open);
    expect(title({ "url.full": "https://key:secret@api.stripe.com/v1/charges?token=abc#frag" })).toBe("POST api.stripe.com/v1/charges");
    expect(title({ "http.url": "HTTP://api.stripe.com:8443" })).toBe("POST api.stripe.com:8443");
    expect(title({ "url.full": "http://ledger.internal:8080/v1?email=a@example.com" })).toBe("POST ledger.internal:8080/v1");
    expect(title({ "url.full": "api.stripe.com/v1/charges?token=abc" })).toBe("POST api.stripe.com/v1/charges");
    expect(title({ "url.full": "https://api.stripe.com/@acme/v1" })).toBe("POST api.stripe.com/@acme/v1");
    expect(title({ "url.full": "https://api.stripe.com/v1" }, { ...STRIPE, operation: "" })).toBe("api.stripe.com/v1");
    expect(title({ "url.full": "http://[::1]:8080/v1?token=abc" })).toBe("POST [::1]:8080/v1");
    expect(["https://key:secret@münchen.de/v1", "http://127.1/v1", "http://[0:0:0:0:0:0:0:1]:8080/v1", "https://API.Stripe.com:443/v1", "grpc://ledger.internal:9000/Post"].map((url) => title({ "url.full": url }))).toEqual(
      ["münchen.de/v1", "127.1/v1", "[0:0:0:0:0:0:0:1]:8080/v1", "API.Stripe.com:443/v1", "ledger.internal:9000/Post"].map((url) => `POST ${url}`),
    );
    for (const slashes of ["https:///", "https:////", "https://\\", "https:\t//"]) expect(title({ "url.full": `${slashes}key:secret@api.stripe.com/v1` }), slashes).toBe("POST api.stripe.com/v1");
    // One whose parts cannot be told apart is not shown.
    for (const bad of ["https://key:se/cret@api.stripe.com", "https://key:12/34@api.stripe.com", "https://key:12?34@api.stripe.com/v1", "https://key:12#34@api.stripe.com/v1", "key:secret@api.stripe.com/v1", "https:/key:secret@api.stripe.com", "grpc:///key:secret@api.stripe.com", "?token=abc", ""]) expect(title({ "url.full": bad }), bad).toBe("POST");
    expect(title({}, STRIPE, "POST api.stripe.com")).toBe("POST api.stripe.com");
    expect(title({ "url.full": "https://db.internal/x" }, PAYMENTS, "SELECT payment_methods")).toBe("SELECT payment_methods");
    expect(title(null, PAYMENTS, "")).toBe("Unnamed call");
  });

  it("13. leaves the day out for a call today, in the person's time zone", () => {
    const now = Date.parse("2026-12-27T20:00:00Z");
    expect(callTime("2026-12-27T14:57:47Z", now, "UTC")).toBe("14:57:47");
    expect(callTime("2026-12-26T14:57:47Z", now, "UTC")).toBe("26 Dec 14:57:47");
    // 01:30 on the 28th in Kolkata: a call 3 hours before it was yesterday there, and today in UTC.
    expect(callTime("2026-12-27T17:00:00Z", now, "Asia/Kolkata")).toBe("27 Dec 22:30:00");
    expect(callTime("2026-12-27T19:00:00Z", now, "Asia/Kolkata")).toBe("00:30:00");
    expect(callTime("soon", now, "UTC")).toBe("–");
    const start = "2026-12-27T14:57:47Z";
    expect(calledBy({ method: "POST", path: "/v1/charges", start }, now, "UTC")).toBe("Called by POST /v1/charges at 14:57:47");
    expect(calledBy({ method: "", path: "", start }, now, "UTC")).toBe("Called at 14:57:47");
  });

  it("14. links a call to its span in its trace", () => {
    const c = { trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", span_id: "00f067aa0ba902b7", start: "2026-12-27T14:57:47Z" };
    expect(callHref("shop", c)).toBe(traceHref("shop", c.trace_id, { start: c.start, span: c.span_id }));
  });

  it("15. says what did not match, naming all the page is narrowed to", () => {
    const all = { ...BASE, env: "" };
    const says = (q: Partial<DependenciesQuery>, requests = 5, app = "") => noMatch({ ...all, ...q }, requests, app);
    expect((["", ...KINDS] as const).map((dep) => says({ dep }))).toEqual(
      [
        ["No dependency calls", "a dependency"],
        ["No database calls", "a database"],
        ["No HTTP calls", "an HTTP service"],
        ["No cache calls", "a cache"],
        ["No queue calls", "a queue"],
        ["No other calls", "any other dependency"],
      ].map(([title, one]) => ({ title, text: `Your requests didn’t call ${one} in the last 24 hours.` })),
    );
    expect(says({ method: "POST", path: "/v1/charges", dep: "queue", app: APP, env: "staging" }, 5, "Billing").text).toBe("Your requests to POST /v1/charges in the Billing app in staging didn’t call a queue in the last 24 hours.");
    expect(says({ app: APP }).text).toBe("Your requests in this app didn’t call a dependency in the last 24 hours.");
    expect((["1h", "6h", "7d"] as const).map((range) => says({ range }).text.replace("Your requests didn’t call a dependency ", ""))).toEqual(["in the last hour.", "in the last 6 hours.", "in the last 7 days."]);
    const window = { from: "2026-12-26T10:00:00Z", to: "2026-12-26T11:00:00Z" };
    expect(says(window).text).toBe("Your requests didn’t call a dependency in this time range.");
    // Without requests it says nothing about what they called.
    expect(says({ ...window, dep: "db" }, 0)).toEqual({ title: "No requests counted", text: "No requests were counted in this time range." });
    expect(says({ env: "staging" }, 0).text).toBe("No requests in staging were counted in the last 24 hours.");
  });

  it("15b. says what the wider page changes", () => {
    const to = (q: Partial<DependenciesQuery>) => wider({ ...BASE, ...q });
    expect([to({ env: "" }), to({ env: "staging" }), to({ env: "staging", range: "7d" })].map((w) => w.label)).toEqual(["Show the last 7 days", "Show 7 days in all environments", "Show all environments"]);
    expect(to({ env: "staging", range: "7d", from: "2026-12-26T10:00:00Z", to: "2026-12-26T11:00:00Z" })).toEqual({ label: "Show 7 days in all environments", query: { ...BASE, env: "", range: "7d", from: "", to: "" } });
  });

  it("16. counts the dependencies in the footer", () => {
    expect([footerText(1, 0), footerText(10, 0), footerText(200, 45)]).toEqual(["1 dependency", "10 dependencies", "Showing the top 200 of 245 dependencies by total time"]);
  });
});

describe("sidebar and chart", () => {
  it("20. reads and writes Failed only, and an old link reads as before", () => {
    const q = parse({ failed_only: "1", dep: "http" });
    expect(q.failedOnly).toBe(true);
    expect(again(q)).toEqual(q);
    expect(dependenciesSearch(q)).toContain("failed_only=1");
    // Anything else is not Failed only, and a link without it writes nothing new.
    expect(parse({ failed_only: "yes" }).failedOnly).toBe(false);
    expect(dependenciesSearch(parse({ dep: "db" }))).not.toContain("failed_only");
  });

  it("21. narrows the rows read here, so Failed only starts no read of its own", () => {
    const q = parse({ failed_only: "1" });
    expect(viewKey("shop", q)).toBe(viewKey("shop", BASE));
    expect(scopeKey("shop", q)).toBe(scopeKey("shop", BASE));
    expect(dependenciesApi("shop", q)).toBe(dependenciesApi("shop", BASE));
    expect(dependenciesApi("shop", q, "timeseries")).toBe("/api/projects/shop/dependencies?env=production&part=timeseries");
    expect(dependenciesApi("shop", { ...q, app: APP }, "apps")).toBe(`/api/projects/shop/dependencies?env=production&app=${APP}&part=apps`);
    expect(callsKey("shop", { ...q, open: STRIPE })).toBe(callsKey("shop", { ...BASE, open: STRIPE }));
    const rows = [{ errors: 0, n: 1 }, { errors: 2, n: 2 }, { errors: 1, n: 3 }].map((r) => ({ ...r, system: "pg", target: "", operation: "" }));
    expect(filterRows(rows, q).map((r) => r.n)).toEqual([2, 3]);
    expect(filterRows(rows, BASE)).toBe(rows);
  });

  it("22. counts and resets the sidebar's filters, keeping time, environment and endpoint", () => {
    const q: DependenciesQuery = { ...BASE, range: "6h", env: "staging", method: "GET", path: "/", dep: "db", app: APP, failedOnly: true, open: PAYMENTS };
    expect(facetsSet(q)).toBe(3);
    expect(facetsSet(BASE)).toBe(0);
    expect(clearFacets(q)).toEqual({ ...BASE, range: "6h", env: "staging", method: "GET", path: "/" });
    expect(clearFilters(q)).toEqual({ ...BASE, range: "6h", env: "staging" });
    expect(hasFilters(clearFacets(q))).toBe(true);
  });

  it("23. splits a bucket into own code and calls, lifting out the picked kind", () => {
    const p = { app_ms: 40, db_ms: 30, http_ms: 20, cache_ms: 5, queue_ms: 0, other_ms: 5 };
    expect(chartLayers(p, "")).toEqual({ own: 40, calls: 60 });
    expect(chartLayers(p, "http")).toEqual({ own: 80, calls: 20 });
    expect(chartLayers(p, "queue")).toEqual({ own: 100, calls: 0 });
    // Nothing below zero, whatever the rollups send.
    expect(chartLayers({ ...p, app_ms: -3, db_ms: -1 }, "db")).toEqual({ own: 30, calls: 0 });
    expect(ownCodeShareOf({ app_ms: 25, request_ms: 100 })).toBe(0.25);
    expect(ownCodeShareOf({ app_ms: 0, request_ms: 0 })).toBeNull();
  });

  it("24. gives Explore's chart helpers the buckets' times", () => {
    const point = { ts: "2026-12-27T10:00:00Z", requests: 4, request_ms: 0, db_ms: 0, http_ms: 0, cache_ms: 0, queue_ms: 0, other_ms: 0, app_ms: 0, calls: 0, errors: 0, total_ms: 0 };
    expect(timelineOf({ from: "a", to: "b", bucket_seconds: 60, points: [point] })).toEqual({
      from: "a",
      to: "b",
      bucket_seconds: 60,
      buckets: [{ ts: point.ts, requests: 4, successful: 0, client_errors: 0, server_errors: 0 }],
    });
    expect(timelineOf({ from: "a", to: "b", bucket_seconds: 60, points: null as never }).buckets).toEqual([]);
  });
});

describe("table order and filters of the rows", () => {
  const row = (target: string, o: Partial<DependencyRow> = {}) =>
    ({ kind: "db", system: "postgresql", target, operation: "SELECT", requests: 1, calls: 1, errors: 0, calls_per_request: 1, avg_ms: 1, max_ms: 1, total_ms: 1, share_of_request_ms: 0.1, share_of_requests: 0.1, request_p50_ms: 0, request_p95_ms: 0, ...o }) as DependencyRow;
  const A = row("a", { total_ms: 30, calls: 1, errors: 2 });
  const B = row("b", { total_ms: 20, calls: 9, operation: "INSERT" });
  const C = row("c", { total_ms: 10, calls: 9, system: "redis", kind: "cache" });

  it("30. orders the rows here, largest first, a tie keeping the API's order, and p95 without an estimate last", () => {
    expect(sortRows([A, B, C], "total")).toEqual([A, B, C]);
    expect(sortRows([A, B, C], "calls").map((r) => r.target)).toEqual(["b", "c", "a"]);
    expect(sortRows([A, B, C], "failed").map((r) => r.target)).toEqual(["a", "b", "c"]);
    const p95 = new Map([["b", 5], ["c", 50]]);
    expect(sortRows([A, B, C], "p95", (r) => p95.get(r.target) ?? null).map((r) => r.target)).toEqual(["c", "b", "a"]);
    expect(sortRows([A, B, C], "share", () => null).map((r) => r.target)).toEqual(["a", "b", "c"]);
  });

  it("31. narrows the rows read by System, Target, Operation and Failed only, without a read", () => {
    const q = parse({ system: "postgresql", op: "INSERT", order: "calls" });
    expect(filterRows([A, B, C], q)).toEqual([B]);
    expect(filterRows([A, B, C], { ...q, operation: "", failedOnly: true })).toEqual([A]);
    expect(filterRows([A, B, C], parse({ target: "c" }))).toEqual([C]);
    expect(rowsFiltered(q)).toBe(true);
    expect(rowsFiltered(parse({ order: "calls" }))).toBe(false);
    expect(clearRowFilters(q)).toEqual({ ...BASE, order: "calls" });
    // None of them is read by the server, nor the order.
    expect(viewKey("shop", q)).toBe(viewKey("shop", BASE));
    expect(dependenciesApi("shop", q, "latency")).toBe("/api/projects/shop/dependencies?env=production&part=latency");
    expect(clearFilters({ ...q, dep: "db" })).toEqual({ ...BASE, order: "calls" });
    // An unknown order is the default, and a value longer than the API takes is not read.
    expect(parse({ order: "nope", system: "x".repeat(65) })).toEqual(BASE);
  });
});

describe("the drawer's tab", () => {
  const open = { sel_kind: "http", sel_system: "http", sel_target: "api.stripe.com", sel_op: "POST" };
  it("33. is in the URL only with a dependency open, Overview left out, and no read depends on it", () => {
    expect(parse({ ...open, tab: "endpoints" }).tab).toBe("endpoints");
    expect(parse({ tab: "endpoints" }).tab).toBe("overview");
    expect(parse({ ...open, tab: "nope" }).tab).toBe("overview");
    expect(dependenciesSearch(parse({ ...open, tab: "overview" }))).not.toContain("tab=");
    expect(closeDrawer(parse({ ...open, tab: "apps" })).tab).toBe("overview");
    const onTab = parse({ ...open, tab: "calls", calls: "latest" });
    expect(callsKey("shop", onTab)).toBe(callsKey("shop", { ...onTab, tab: "overview" }));
    expect(dependenciesApi("shop", onTab, "calls")).not.toContain("tab=");
    expect(viewKey("shop", onTab)).toBe(viewKey("shop", BASE));
  });

  it("34. names the detail read by time, scope and dependency, without the calls' choices, the kind or the row filters", () => {
    const q = parse({ ...open, range: "7d", dep: "http", tab: "apps", calls: "latest", failed: "1", system: "x", order: "calls" });
    expect(detailApi("shop", q, "endpoints")).toBe(
      "/api/projects/shop/dependencies/detail?range=7d&env=production&sel_kind=http&sel_system=http&sel_target=api.stripe.com&sel_op=POST&part=endpoints",
    );
  });
});
