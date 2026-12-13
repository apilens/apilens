import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retrySeconds, runCountdown, secondsUntil } from "./retry-after";

describe("retrySeconds", () => {
  it("rounds up and caps at an hour", () => {
    expect(retrySeconds(42)).toBe(42);
    expect(retrySeconds(1.2)).toBe(2);
    expect(retrySeconds("30")).toBe(30);
    expect(retrySeconds(86400)).toBe(3600);
  });

  it("is 0 for missing, negative or junk values", () => {
    expect(retrySeconds(null)).toBe(0);
    expect(retrySeconds(undefined)).toBe(0);
    expect(retrySeconds("")).toBe(0);
    expect(retrySeconds("soon")).toBe(0);
    expect(retrySeconds(-5)).toBe(0);
  });
});

describe("secondsUntil", () => {
  it("counts whole seconds up and stops at zero", () => {
    expect(secondsUntil(10_000, 0)).toBe(10);
    expect(secondsUntil(10_000, 9_001)).toBe(1);
    expect(secondsUntil(10_000, 10_000)).toBe(0);
    expect(secondsUntil(10_000, 12_000)).toBe(0);
  });
});

describe("runCountdown", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ticks once a second and reaches 0", () => {
    const ticks: number[] = [];
    runCountdown(3, (left) => ticks.push(left));
    expect(ticks).toEqual([3]);
    vi.advanceTimersByTime(1000);
    expect(ticks).toEqual([3, 2]);
    vi.advanceTimersByTime(2000);
    expect(ticks).toEqual([3, 2, 1, 0]);
    vi.advanceTimersByTime(5000);
    expect(ticks).toEqual([3, 2, 1, 0]); // stops at zero
  });

  it("catches up after the tab sleeps instead of drifting", () => {
    const ticks: number[] = [];
    let clock = 0;
    runCountdown(60, (left) => ticks.push(left), () => clock);
    clock = 45_000; // timers were throttled; the next one fires late
    vi.advanceTimersByTime(1000);
    expect(ticks.at(-1)).toBe(15);
  });

  it("stops early when cancelled", () => {
    const ticks: number[] = [];
    const stop = runCountdown(5, (left) => ticks.push(left));
    stop();
    vi.advanceTimersByTime(10_000);
    expect(ticks).toEqual([5]);
  });

  it("reports 0 at once for no wait", () => {
    const ticks: number[] = [];
    runCountdown(0, (left) => ticks.push(left));
    expect(ticks).toEqual([0]);
  });
});
