import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type TraceRow, type Traces } from "./identity";
import { SessionExpiredError } from "./server-session";
import { parseTracesQuery } from "./traces";
import { STORED_CHECK_MS, logReadFailure, readTraces } from "./traces-read";

const ROW = { trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" } as TraceRow;
const answer = (traces: TraceRow[], next_cursor = ""): Traces => ({ range: "24h", from: "", to: "", total: traces.length, traces, next_cursor });

const session = { call: <T>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "at" }) };

type Options = { signal?: AbortSignal };
/** A client that gives each read the next answer: a page, an error, or what a function makes of its options. */
function client(...answers: (Traces | Error | ((o: Options) => Promise<Traces>))[]) {
  const traces = vi.fn(async (_project: string, _q: Record<string, unknown>, o: Options) => {
    const next = answers.shift();
    if (next === undefined) throw new Error("one read too many");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(o) : next;
  });
  return { traces, params: () => traces.mock.calls.map((c) => c[1]) };
}
const read = (url: Record<string, string>, c: ReturnType<typeof client>, cursor = "") => readTraces(session, "shop", parseTracesQuery(url, "production"), cursor, c as never);

afterEach(() => vi.restoreAllMocks());

describe("readTraces", () => {
  it("reads once when the first page has rows, or for a next page", async () => {
    const rows = client(answer([ROW], "c1"));
    expect(await read({}, rows)).toEqual({ traces: [ROW], total: 1, next_cursor: "c1", stored: true });
    expect(rows.params()).toEqual([{ range: "24h", env: "production", sort: "latest", limit: 50 }]);

    const next = client(answer([]));
    expect((await read({}, next, "c1")).stored).toBe(true);
    expect(next.params()).toEqual([{ range: "24h", env: "production", sort: "latest", limit: 50, cursor: "c1" }]);
  });

  it("says nothing is stored when 7 days of every environment are empty too", async () => {
    const c = client(answer([]), answer([]));
    expect(await read({}, c)).toEqual({ traces: [], total: 0, next_cursor: "", stored: false });
    expect(c.params()[1]).toEqual({ range: "7d", limit: 1 });
  });

  it("says something is stored when 7 days have a trace", async () => {
    expect((await read({}, client(answer([]), answer([ROW])))).stored).toBe(true);
  });

  it("assumes something is stored when the check fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await read({}, client(answer([]), new ApiError({ status: 503, code: "unavailable" })))).toEqual({ traces: [], total: 0, next_cursor: "", stored: true });
    expect(log).toHaveBeenCalledExactlyOnceWith("trace read failed: traces/stored status=503 code=unavailable request_id=-");
  });

  it("gives the check 3 seconds, and assumes something is stored after that", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const never = (o: Options) => new Promise<Traces>((_, reject) => o.signal?.addEventListener("abort", () => reject(new ApiError({ status: 0, code: "timeout" }))));
    const c = client(answer([]), never);
    const page = read({}, c);
    await vi.waitFor(() => expect(c.traces).toHaveBeenCalledTimes(2));
    limit.abort();
    expect((await page).stored).toBe(true);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(STORED_CHECK_MS);
    expect(STORED_CHECK_MS).toBe(3000);
  });

  it("does not hide that the session is over", async () => {
    await expect(read({}, client(answer([]), new SessionExpiredError()))).rejects.toThrow(SessionExpiredError);
    await expect(read({}, client(new ApiError({ status: 503, code: "unavailable" })))).rejects.toThrow("unavailable");
  });

  it("reads once with a filter or an app set", async () => {
    for (const url of [{ min: "500" }, { kind: "job" }, { app: "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b" }] as Record<string, string>[]) {
      const c = client(answer([]));
      expect((await read(url, c)).stored).toBe(true);
      expect(c.traces).toHaveBeenCalledTimes(1);
    }
  });

  it("reads once when the list already covered 7 days of every environment", async () => {
    const c = client(answer([]));
    expect((await read({ range: "7d", env: "all" }, c)).stored).toBe(false);
    expect(c.traces).toHaveBeenCalledTimes(1);
    // One environment, or a window, is not everything.
    expect((await read({ range: "7d" }, client(answer([]), answer([ROW])))).stored).toBe(true);
    expect((await read({ range: "7d", env: "all", from: "2026-12-20T10:00:00Z", to: "2026-12-21T10:00:00Z" }, client(answer([]), answer([ROW])))).stored).toBe(true);
  });
});

describe("logReadFailure", () => {
  it("logs the read, status, code and request id, and nothing that was asked", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const url = "http://api/api/v1/traces/spans?path=/v1/charges&consumer=acme&name=payment_methods";
    logReadFailure("traces/spans", new ApiError({ status: 504, code: "timeout", message: `GET ${url} timed out`, requestId: "req_1", cause: new Error(url) }));
    expect(log.mock.calls).toEqual([["trace read failed: traces/spans status=504 code=timeout request_id=req_1"]]);
  });

  it("leaves an expired session and other errors to their own handling", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    logReadFailure("traces", new SessionExpiredError());
    logReadFailure("traces", new Error("bug"));
    expect(log).not.toHaveBeenCalled();
  });
});
