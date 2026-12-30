import { describe, expect, it } from "vitest";
import { percentileBuckets } from "./duration-chart";
import { serviceColour, timeSplit } from "./trace-table";

describe("timeSplit", () => {
  it("splits a trace's time into database, HTTP and its own code", () => {
    expect(timeSplit({ duration_ms: 100, db_ms: 50, db_calls: 2, http_ms: 25, http_calls: 1 })).toEqual({ db: 0.5, http: 0.25, code: 0.25 });
  });
  it("never lets overlapping calls pass the trace's duration", () => {
    expect(timeSplit({ duration_ms: 10, db_ms: 30, db_calls: 4, http_ms: 5, http_calls: 1 })).toEqual({ db: 1, http: 0, code: 0 });
  });
  it("ignores time without calls, and a zero duration", () => {
    expect(timeSplit({ duration_ms: 10, db_ms: 5, db_calls: 0, http_ms: 0, http_calls: 0 })).toEqual({ db: 0, http: 0, code: 1 });
    expect(timeSplit({ duration_ms: 0, db_ms: 5, db_calls: 1, http_ms: 0, http_calls: 0 })).toEqual({ db: 0, http: 0, code: 0 });
  });
});

describe("percentileBuckets", () => {
  it("names the bucket each share of the traces falls in", () => {
    const b = [{ traces: 10 }, { traces: 40 }, { traces: 45 }, { traces: 5 }];
    expect(percentileBuckets(b, [0.5, 0.95])).toEqual([1, 2]);
  });
  it("is -1 with no traces", () => {
    expect(percentileBuckets([{ traces: 0 }], [0.5])).toEqual([-1]);
  });
});

describe("serviceColour", () => {
  it("gives a service the same colour every time", () => {
    expect(serviceColour("shop-orders")).toBe(serviceColour("shop-orders"));
    expect(serviceColour("shop-orders")).toMatch(/^var\(--env-/);
  });
});
