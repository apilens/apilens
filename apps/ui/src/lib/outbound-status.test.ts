import { describe, expect, it } from "vitest";
import { hasStatuses, isEstimatedSplit, splitBasis, statusShares } from "./outbound-status";

/** A split whose stored calls each stand for themselves unless `stored` says fewer spans are behind it. */
const split = (estimated: number, ok = 0, redirects = 0, client = 0, server = 0, none = 0, stored = estimated) => ({
  stored_calls: stored,
  estimated_calls: estimated,
  success: ok,
  redirects,
  client_errors: client,
  server_errors: server,
  no_status: none,
});

describe("statusShares", () => {
  it("gives each class with calls its share of the calls, in order", () => {
    expect(statusShares(split(10, 5, 0, 2, 2, 1)).map((p) => [p.label, p.calls, p.share])).toEqual([
      ["2xx", 5, 0.5],
      ["4xx", 2, 0.2],
      ["5xx", 2, 0.2],
      ["No response", 1, 0.1],
    ]);
  });

  it("is empty when nothing is stored, and never above 1", () => {
    expect(statusShares(split(0))).toEqual([]);
    expect(statusShares(split(Number.NaN, 3))).toEqual([]);
    expect(statusShares(split(2, 5))[0].share).toBe(1);
  });

  it("divides weighted classes by the estimated calls, not by the stored spans", () => {
    // 12 stored spans standing for 100 calls: 9 kept at 1 in 10 (90 calls), 2 failed ones kept always, 1 at 1 in 8.
    const parts = statusShares(split(100, 90, 0, 8, 2, 0, 12));
    expect(parts.map((p) => [p.label, p.share])).toEqual([
      ["2xx", 0.9],
      ["4xx", 0.08],
      ["5xx", 0.02],
    ]);
    expect(parts.reduce((n, p) => n + p.share, 0)).toBeCloseTo(1);
    expect(parts.every((p) => p.share <= 1)).toBe(true);
  });

  it("is empty without an estimated count, whatever is stored", () => {
    expect(statusShares(split(0, 3, 0, 0, 0, 0, 12))).toEqual([]);
  });
});

describe("hasStatuses", () => {
  it("is false when no stored call carries a status", () => {
    expect(hasStatuses(split(0))).toBe(false);
    expect(hasStatuses(split(4, 0, 0, 0, 0, 4))).toBe(false);
    expect(hasStatuses(split(4, 1, 0, 0, 0, 3))).toBe(true);
  });

  it("compares the weighted classes with the estimated calls", () => {
    // 5 stored spans, 40 estimated calls, 30 of them without a status: more than the spans, fewer than the calls.
    expect(hasStatuses(split(40, 10, 0, 0, 0, 30, 5))).toBe(true);
    expect(hasStatuses(split(40, 0, 0, 0, 0, 40, 5))).toBe(false);
  });
});

describe("the split's basis", () => {
  it("is an estimate unless every stored call stands for itself", () => {
    expect(isEstimatedSplit({ reliability: "exact" })).toBe(false);
    expect(isEstimatedSplit({ reliability: "high" })).toBe(true);
    expect(isEstimatedSplit({ reliability: "low" })).toBe(true);
  });

  it("says how many stored calls it is built on", () => {
    expect(splitBasis({ stored_calls: 1234, reliability: "exact" })).toBe("1,234 stored calls");
    expect(splitBasis({ stored_calls: 1, reliability: "exact" })).toBe("1 stored call");
    expect(splitBasis({ stored_calls: 42, reliability: "high" })).toBe("An estimate from 42 stored calls");
    expect(splitBasis({ stored_calls: 1, reliability: "low" })).toBe("An estimate from 1 stored call");
  });
});
