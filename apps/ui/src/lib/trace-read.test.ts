import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type TraceSummary } from "./identity";
import { SessionExpiredError } from "./server-session";
import { WHOLE_SUMMARY_MS, checkTraceIds, logTraceFailure, readSummary, startParam } from "./trace-read";

const ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const START = "2026-12-27T14:58:13Z";
const session = { call: <T>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "at" }) };
const whole = { trace_id: ID, range_limited: false } as TraceSummary;
const near = { trace_id: ID, range_limited: true } as TraceSummary;

type Options = { signal?: AbortSignal };
/** A client that gives each read the next answer. */
function client(...answers: (TraceSummary | Error | ((o: Options) => Promise<TraceSummary>))[]) {
  const traceSummary = vi.fn(async (_project: string, _trace: string, _start: string | undefined, o: Options) => {
    const next = answers.shift();
    if (next === undefined) throw new Error("one read too many");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(o) : next;
  });
  return { traceSummary, starts: () => traceSummary.mock.calls.map((c) => c[2]) };
}
const read = (start: string, c: ReturnType<typeof client>) => readSummary(session, "shop", ID, start, c as never);

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("readSummary", () => {
  it("22. reads once without a start time", async () => {
    const c = client(whole);
    expect(await read("", c)).toBe(whole);
    expect(c.starts()).toEqual([undefined]);
  });

  it("23. with one, still reads every stored day first", async () => {
    const c = client(whole);
    expect(await read(START, c)).toBe(whole);
    expect(c.starts()).toEqual([undefined]);
  });

  it("24. reads near the start time when that fails or takes too long", async () => {
    const down = client(new ApiError({ status: 503, code: "unavailable", requestId: "r1" }), near);
    expect(await read(START, down)).toBe(near);
    expect(down.starts()).toEqual([undefined, START]);
    expect(console.error).toHaveBeenCalledWith("trace read failed: trace/summary-whole status=503 code=unavailable request_id=r1");

    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const slow = client((o) => (o.signal?.aborted ? Promise.reject(new ApiError({ status: 0, code: "network_error" })) : Promise.resolve(whole)), near);
    expect(await read(START, slow)).toBe(near);
    expect(timeout).toHaveBeenCalledWith(WHOLE_SUMMARY_MS);
    expect(slow.traceSummary.mock.calls[1][3].signal).toBeUndefined();
  });

  it("25. does not read again when nothing is stored or the session is over", async () => {
    for (const err of [new ApiError({ status: 404, code: "not_found" }), new SessionExpiredError()]) {
      const c = client(err);
      await expect(read(START, c)).rejects.toBe(err);
      expect(c.starts()).toEqual([undefined]);
    }
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("the handlers' input", () => {
  it("refuses malformed ids as unknown, and a malformed start as invalid", () => {
    expect(() => checkTraceIds(ID, "00f067aa0ba902b7")).not.toThrow();
    for (const ids of [["nope"], [ID, "nope"]] as [string, string?][]) expect(() => checkTraceIds(...ids)).toThrow(expect.objectContaining({ status: 404 }));
    expect(startParam(new URLSearchParams({ start: START }))).toBe(START);
    expect(startParam(new URLSearchParams())).toBe("");
    expect(() => startParam(new URLSearchParams({ start: "yesterday" }))).toThrow(expect.objectContaining({ status: 422 }));
  });

  it("logs a failed read, but not a trace that is not stored", () => {
    logTraceFailure("trace/spans", new ApiError({ status: 404, code: "not_found" }));
    expect(console.error).not.toHaveBeenCalled();
    logTraceFailure("trace/spans", new ApiError({ status: 500, code: "server_error" }));
    expect(console.error).toHaveBeenCalledTimes(1);
  });
});
