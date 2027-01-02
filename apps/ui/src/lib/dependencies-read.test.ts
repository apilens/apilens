import { afterEach, describe, expect, it, vi } from "vitest";
import { type DependencyId, parseDependenciesQuery } from "./dependencies";
import { readAppCalls, readApps, readCalls, readDependencies, readEndpoints, readLatency, readOverview, readSummary, readTimeseries } from "./dependencies-read";
import { ApiError, type Dependencies, type DependencyRow, type DependencySpan, type DependencySpans } from "./identity";
import { SessionExpiredError } from "./server-session";
import { STORED_CHECK_MS } from "./traces-read";

const APP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const ROW = { kind: "db", system: "postgresql", target: "payments", operation: "SELECT", calls: 3 } as DependencyRow;
const KIND = { kind: "db" as const, calls: 3, errors: 0, total_ms: 30 };
const answer = (dependencies: DependencyRow[]): Dependencies => ({ range: "24h", from: "", to: "", requests: 5, request_ms: 100, kinds: dependencies.length ? [KIND] : [], dependencies, more: 0 });
const EMPTY = { requests: 5, request_ms: 100, kinds: [], dependencies: [], more: 0 };
const down = () => new ApiError({ status: 503, code: "unavailable" });

const session = { call: <T>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "at" }) };

type Options = { signal?: AbortSignal };
/** A read that gives each call the next answer: a value, an error, or what a function makes of its options. */
function answering<T>(answers: (T | Error | ((o: Options) => Promise<T>))[]) {
  return vi.fn(async (_project: string, _q: Record<string, unknown>, o: Options) => {
    const next = answers.shift();
    if (next === undefined) throw new Error("one read too many");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? (next as (o: Options) => Promise<T>)(o) : next;
  });
}
const client = (...answers: Parameters<typeof answering<Dependencies>>[0]) => {
  const dependencies = answering(answers);
  return { dependencies, params: () => dependencies.mock.calls.map((c) => c[1]) };
};
const query = (url: Record<string, string>) => parseDependenciesQuery(url, "production");
const read = (url: Record<string, string>, c: ReturnType<typeof client>) => readDependencies(session, "shop", query(url), c as never);

afterEach(() => vi.restoreAllMocks());

describe("readDependencies", () => {
  it("17. reads once when there are rows, and the summary without the kind", async () => {
    const url = { range: "6h", app: APP, method: "POST", path: "/v1/charges", dep: "db" };
    const params = { range: "6h", env: "production", app: APP, method: "POST", path: "/v1/charges" };
    const rows = client(answer([ROW]));
    expect(await read(url, rows)).toEqual({ ...EMPTY, kinds: [KIND], dependencies: [ROW], counted: true });
    expect(rows.params()).toEqual([{ ...params, kind: "db" }]);

    // Only the totals: the rows stay on the server.
    const c = client(answer([ROW]));
    expect(await readSummary(session, "shop", query(url), c as never)).toEqual({ requests: 5, request_ms: 100, kinds: [KIND] });
    expect(c.params()).toEqual([params]);
    // Nothing narrows this one, and it still does not check.
    const plain = client(answer([]));
    await readSummary(session, "shop", query({}), plain as never);
    expect(plain.dependencies).toHaveBeenCalledTimes(1);
  });

  it("18. says nothing was counted when 7 days of every environment are empty too", async () => {
    const c = client(answer([]), answer([]));
    expect(await read({}, c)).toEqual({ ...EMPTY, counted: false });
    expect(c.params()).toEqual([{ range: "24h", env: "production" }, { range: "7d" }]);
  });

  it("19. says something was counted when 7 days have a dependency", async () => {
    expect(await read({}, client(answer([]), answer([ROW])))).toEqual({ ...EMPTY, counted: true });
  });

  it("20. assumes something was counted when the check fails or takes over 3 seconds", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await read({}, client(answer([]), down()))).toEqual({ ...EMPTY, counted: true });
    expect(log).toHaveBeenCalledExactlyOnceWith("trace read failed: dependencies/counted status=503 code=unavailable request_id=-");

    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const c = client(answer([]), (o) => new Promise((_, reject) => o.signal?.addEventListener("abort", () => reject(new ApiError({ status: 0, code: "timeout" })))));
    const page = read({}, c);
    await vi.waitFor(() => expect(c.dependencies).toHaveBeenCalledTimes(2));
    limit.abort();
    expect((await page).counted).toBe(true);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(STORED_CHECK_MS);
    expect(STORED_CHECK_MS).toBe(3000);
  });

  it("21. does not check with a kind, an endpoint or an app set", async () => {
    for (const url of [{ dep: "queue" }, { method: "GET", path: "/" }, { app: APP }] as Record<string, string>[]) {
      const c = client(answer([]));
      expect((await read(url, c)).counted).toBe(true);
      expect(c.dependencies).toHaveBeenCalledTimes(1);
    }
  });

  it("22. does not check when the read already covered 7 days of every environment", async () => {
    const c = client(answer([]));
    expect((await read({ range: "7d", env: "all" }, c)).counted).toBe(false);
    expect(c.dependencies).toHaveBeenCalledTimes(1);
    // One environment, or a window, is not everything.
    expect((await read({ range: "7d" }, client(answer([]), answer([ROW])))).counted).toBe(true);
    expect((await read({ range: "7d", env: "all", from: "2026-12-20T10:00:00Z", to: "2026-12-21T10:00:00Z" }, client(answer([]), answer([ROW])))).counted).toBe(true);
  });
});

describe("readCalls", () => {
  const SPAN: DependencySpan = {
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", span_id: "00f067aa0ba902b7", name: "POST", service_name: "payments-api", start: "2026-12-27T14:57:47Z", duration_ms: 4210, status: "error",
    method: "POST", path: "/v1/charges", consumer_id: "acme", attributes: { "url.full": "https://api.stripe.com/v1/charges?key=secret", "db.statement": "SELECT secret" },
  };
  const spans = (...list: DependencySpan[]): DependencySpans => ({ range: "24h", from: "", to: "", spans: list });
  async function calls(url: Record<string, string>, open: DependencyId, next: DependencySpans | Error) {
    const dependencySpans = answering([next]);
    const list = await readCalls(session, "shop", { ...query({ ...url, sel_kind: open.kind, sel_system: open.system }), open }, { dependencySpans } as never);
    return { list, params: dependencySpans.mock.calls[0][1] };
  }

  it("23. asks for exactly the open dependency", async () => {
    const all = await calls({ env: "all", from: "2026-12-26T10:00:00Z", to: "2026-12-27T10:00:00Z", app: APP, method: "POST", path: "/v1/charges", dep: "http", calls: "latest", failed: "1" }, { kind: "http", system: "http", target: "api.stripe.com", operation: "POST" }, spans());
    expect(all.params).toEqual({
      from: "2026-12-26T10:00:00Z", to: "2026-12-27T10:00:00Z", app: APP, method: "POST", path: "/v1/charges",
      kind: "http", system: "http", target: "api.stripe.com", has_target: true, operation: "POST", status: "error", sort: "latest", limit: 20,
    });
    const bare = await calls({}, { kind: "db", system: "sqlite", target: "", operation: "" }, spans());
    expect(bare.params).toEqual({ range: "24h", env: "production", kind: "db", system: "sqlite", target: "", has_target: true, sort: "slowest", limit: 20 });
  });

  it("24. keeps the attributes on the server", async () => {
    const { list } = await calls({}, { kind: "http", system: "http", target: "api.stripe.com", operation: "POST" }, spans(SPAN, { ...SPAN, status: "unset", attributes: null }));
    const { trace_id, span_id, start, duration_ms, method, path } = SPAN;
    expect(list).toEqual([
      { trace_id, span_id, title: "POST api.stripe.com/v1/charges", start, duration_ms, failed: true, method, path },
      { trace_id, span_id, title: "POST", start, duration_ms, failed: false, method, path },
    ]);
    expect(JSON.stringify(list)).not.toContain("secret");
  });

  it("25. does not hide that the session is over, or that a read failed", async () => {
    const over = () => new SessionExpiredError();
    await expect(read({}, client(over()))).rejects.toThrow(SessionExpiredError);
    await expect(read({}, client(answer([]), over()))).rejects.toThrow(SessionExpiredError);
    await expect(readSummary(session, "shop", query({ dep: "db" }), client(over()) as never)).rejects.toThrow(SessionExpiredError);
    await expect(calls({}, { kind: "db", system: "sqlite", target: "", operation: "" }, over())).rejects.toThrow(SessionExpiredError);
    await expect(read({}, client(down()))).rejects.toThrow("unavailable");
  });
});

describe("readTimeseries and readApps", () => {
  it("25. reads the time over the range for the scope, whatever the kind", async () => {
    const series = { range: "6h", from: "a", to: "b", bucket_seconds: 300, totals: {}, points: null };
    const dependencyTimeseries = answering([series]);
    const t = await readTimeseries(session, "shop", query({ range: "6h", app: APP, method: "GET", path: "/", dep: "db", failed_only: "1" }), { dependencyTimeseries } as never);
    expect(t.points).toEqual([]);
    expect(dependencyTimeseries.mock.calls[0][1]).toEqual({ range: "6h", env: "production", app: APP, method: "GET", path: "/" });
  });

  it("26. counts every app, whatever the app filter", async () => {
    const apps = [{ app_id: APP, slug: "shop", name: "Shop", calls: 3 }];
    const dependencyApps = answering([{ range: "24h", from: "", to: "", apps }, { range: "24h", from: "", to: "", apps: null }]);
    expect(await readApps(session, "shop", query({ app: APP, path: "/", method: "GET" }), { dependencyApps } as never)).toEqual(apps);
    expect(dependencyApps.mock.calls[0][1]).toEqual({ range: "24h", env: "production", method: "GET", path: "/" });
    expect(await readApps(session, "shop", query({}), { dependencyApps } as never)).toEqual([]);
  });

  it("27. lets a failed read fail, for the route to answer it", async () => {
    const dependencyTimeseries = answering([down()]);
    await expect(readTimeseries(session, "shop", query({}), { dependencyTimeseries } as never)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("readLatency", () => {
  it("32. reads the estimates of the table's state, the kind included", async () => {
    const rows = [{ kind: "db", system: "postgresql", target: "payments", operation: "SELECT", samples: 3, estimated_calls: 3, margin: 0, reliability: "exact", p50_ms: 1, p95_ms: 2, p99_ms: 3 }];
    const dependencyLatency = answering([{ range: "6h", from: "", to: "", dependencies: rows, more: 0 }, { range: "24h", from: "", to: "", dependencies: null, more: 0 }]);
    expect(await readLatency(session, "shop", query({ range: "6h", dep: "db", app: APP, system: "x", order: "p95" }), { dependencyLatency } as never)).toEqual(rows);
    expect(dependencyLatency.mock.calls[0][1]).toEqual({ range: "6h", env: "production", app: APP, kind: "db" });
    expect(await readLatency(session, "shop", query({}), { dependencyLatency } as never)).toEqual([]);
  });
});

describe("the drawer's reads", () => {
  const OPEN = { sel_kind: "http", sel_system: "http", sel_target: "api.stripe.com", sel_op: "POST" };
  const one = { kind: "http", system: "http", target: "api.stripe.com", has_target: true, operation: "POST" };
  const open = () => {
    const q = query({ range: "6h", ...OPEN });
    return { ...q, open: q.open! };
  };
  const time = (calls: number) => ({ range: "6h", from: "", to: "", bucket_seconds: 60, points: [], totals: { calls, errors: 1, total_ms: 10 } });
  const lat = (target: string) => ({ kind: "http", system: "http", target, operation: "POST", samples: 3, estimated_calls: 3, margin: 0, reliability: "exact", p50_ms: 1, p95_ms: 2, p99_ms: 3 });

  it("35. the overview reads the time series by the dependency, picks its percentiles, and survives failed estimates", async () => {
    const dependencyTimeseries = answering([time(9)]);
    const dependencyLatency = answering([{ range: "6h", from: "", to: "", dependencies: [lat("other.com"), lat("api.stripe.com")], more: 0 }]);
    const dependencyStatusCodes = answering([new Error("down")]);
    const got = await readOverview(session, "shop", open(), { dependencyTimeseries, dependencyLatency, dependencyStatusCodes } as never);
    expect(dependencyTimeseries.mock.calls[0][1]).toEqual({ range: "6h", env: "production", ...one });
    expect(dependencyLatency.mock.calls[0][1]).toEqual({ range: "6h", env: "production", kind: "http" });
    const { kind: _k, ...notKind } = one;
    expect(dependencyStatusCodes.mock.calls[0][1]).toEqual({ range: "6h", env: "production", ...notKind });
    expect(got.timeseries.totals.calls).toBe(9);
    expect(got.latency).toMatchObject({ target: "api.stripe.com" });
    expect(got.status).toBe("failed");
  });

  it("36. a database has no status codes, and no stored call means no percentiles", async () => {
    const q = query({ range: "6h", sel_kind: "db", sel_system: "postgresql", sel_target: "payments" });
    const dependencyStatusCodes = answering([]);
    const got = await readOverview(session, "shop", { ...q, open: q.open! }, { dependencyTimeseries: answering([time(1)]), dependencyLatency: answering([{ dependencies: null }]), dependencyStatusCodes } as never);
    expect([got.latency, got.status, dependencyStatusCodes.mock.calls.length]).toEqual([null, null, 0]);
  });

  it("37. the endpoints are read by the dependency, at most 50", async () => {
    const dependencyEndpoints = answering([{ endpoints: null, more: 0 }]);
    expect(await readEndpoints(session, "shop", open(), { dependencyEndpoints } as never)).toEqual({ endpoints: [], more: 0 });
    expect(dependencyEndpoints.mock.calls[0][1]).toEqual({ range: "6h", env: "production", ...one, limit: 50 });
  });

  it("38. the apps are the ten busiest, each read by app and dependency, without the ones that never called it", async () => {
    const apps = Array.from({ length: 12 }, (_, i) => ({ app_id: `a${i}`, name: `App ${i}`, requests: 1, dependency_ms: 100 - i }));
    const dependencyApps = answering([{ apps }]);
    const dependencyTimeseries = answering(Array.from({ length: 10 }, (_, i) => time(i === 3 ? 0 : 10 - i)));
    const got = await readAppCalls(session, "shop", open(), { dependencyApps, dependencyTimeseries } as never);
    expect(dependencyTimeseries.mock.calls).toHaveLength(10);
    expect(dependencyTimeseries.mock.calls[2][1]).toEqual({ range: "6h", env: "production", app: "a2", ...one });
    expect(got.apps.map((a) => a.app_id)).toEqual(["a0", "a1", "a2", "a4", "a5", "a6", "a7", "a8", "a9"]);
    expect(got.more).toBe(2);
  });
});
