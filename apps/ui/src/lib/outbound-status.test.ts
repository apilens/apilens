import { describe, expect, it } from "vitest";
import { hasStatuses, statusShares } from "./outbound-status";

const split = (stored: number, ok = 0, redirects = 0, client = 0, server = 0, none = 0) => ({
  stored_calls: stored,
  success: ok,
  redirects,
  client_errors: client,
  server_errors: server,
  no_status: none,
});

describe("statusShares", () => {
  it("gives each class with calls its share of the stored calls, in order", () => {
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
});

describe("hasStatuses", () => {
  it("is false when no stored call carries a status", () => {
    expect(hasStatuses(split(0))).toBe(false);
    expect(hasStatuses(split(4, 0, 0, 0, 0, 4))).toBe(false);
    expect(hasStatuses(split(4, 1, 0, 0, 0, 3))).toBe(true);
  });
});
