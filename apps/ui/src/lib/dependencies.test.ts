import { describe, expect, it } from "vitest";
import { callRow, depFilter, failureShare, hasBreakdown, perRequestMs, shownParts, timeParts, timeShares } from "./dependencies";
import type { DependencyTime } from "./identity";

const time = (over: Partial<DependencyTime> = {}): DependencyTime => ({
  requests: 3,
  request_ms: 1000,
  db_ms: 205,
  http_ms: 400,
  cache_ms: 0,
  queue_ms: 0,
  other_ms: 0,
  ai_ms: 0,
  app_ms: 395,
  calls: 4,
  errors: 1,
  total_ms: 605,
  ...over,
});

describe("time breakdown", () => {
  it("folds cache, queue and other into one part", () => {
    expect(timeParts(time({ cache_ms: 10, queue_ms: 20, other_ms: 5 }))).toEqual({ app: 395, db: 205, http: 400, other: 35, ai: 0 });
  });

  it("has nothing to draw without requests or without any dependency or AI time", () => {
    expect(hasBreakdown(null)).toBe(false);
    expect(hasBreakdown(time({ requests: 0, request_ms: 0 }))).toBe(false);
    expect(hasBreakdown(time({ db_ms: 0, http_ms: 0, app_ms: 1000 }))).toBe(false);
    expect(hasBreakdown(time({ db_ms: 0, http_ms: 0, ai_ms: 100 }))).toBe(true);
    expect(hasBreakdown(time())).toBe(true);
  });

  it("always shows app code, database and HTTP, and the rest only with time", () => {
    expect(shownParts(time())).toEqual(["app", "db", "http"]);
    expect(shownParts(time({ queue_ms: 1, ai_ms: 9 }))).toEqual(["app", "db", "http", "other", "ai"]);
  });

  it("gives each shown part its share of the response time", () => {
    expect(timeShares(time()).map((s) => [s.key, s.ms, s.share])).toEqual([
      ["app", 395, 0.395],
      ["db", 205, 0.205],
      ["http", 400, 0.4],
    ]);
    // Parallel calls: the shares may pass 1, and app code is already floored at 0 by the API.
    expect(timeShares(time({ db_ms: 1500, app_ms: 0 })).find((s) => s.key === "db")?.share).toBe(1.5);
  });
});

describe("dependency detail", () => {
  it("does not call no calls a 0% failure share", () => {
    expect(failureShare(0, 0)).toBeNull();
    expect(failureShare(4, 1)).toBe(0.25);
    expect(failureShare(4, 0)).toBe(0);
    expect(failureShare(2, 5)).toBe(1);
  });

  it("averages time per request only when there are requests", () => {
    expect(perRequestMs(300, 0)).toBeNull();
    expect(perRequestMs(300, 4)).toBe(75);
  });

  it("names the open dependency exactly, every operation when it has none", () => {
    expect(depFilter({ kind: "http", system: "http", target: "api.stripe.com", operation: "POST" })).toEqual({ kind: "http", system: "http", target: "api.stripe.com", has_target: true, operation: "POST" });
    expect(depFilter({ kind: "db", system: "postgresql", target: "", operation: "" })).toEqual({ kind: "db", system: "postgresql", target: "", has_target: true });
  });

  it("splits a bucket's calls into succeeded and failed", () => {
    expect(callRow({ ts: "t", calls: 5, errors: 2, total_ms: 40 })).toEqual({ ts: "t", ok: 3, failed: 2, total_ms: 40 });
    expect(callRow({ ts: "t", calls: 1, errors: 3, total_ms: 0 })).toEqual({ ts: "t", ok: 0, failed: 1, total_ms: 0 });
  });
});
