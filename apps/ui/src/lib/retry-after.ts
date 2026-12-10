// The live countdown behind a 429's `retry_after`: auth actions (send a code, check a code,
// resend) stay disabled while it runs and come back by themselves at zero. It counts against the
// wall clock, not ticks, so a tab left in the background shows the right time when it returns.

import { useCallback, useEffect, useState } from "react";

/** Longest wait the UI will count down; anything longer is shown as an hour. */
const MAX_SECONDS = 3600;

/** Whole seconds from a `retry_after` value (a number or a query string), or 0 when absent or bad. */
export function retrySeconds(raw: unknown): number {
  const n = typeof raw === "string" ? Number(raw.trim() || Number.NaN) : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), MAX_SECONDS) : 0;
}

/** Whole seconds left until `until` (epoch ms) at `now`, never below zero. */
export function secondsUntil(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/**
 * Calls `onTick` with the seconds left now, then on each whole second until it reaches 0 (the
 * last call). Returns a function that stops it early.
 */
export function runCountdown(seconds: number, onTick: (left: number) => void, now: () => number = Date.now): () => void {
  const until = now() + retrySeconds(seconds) * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    const left = secondsUntil(until, now());
    onTick(left);
    // Wake on the next whole-second boundary of the deadline.
    if (left > 0) timer = setTimeout(tick, (until - now()) % 1000 || 1000);
  };
  tick();
  return () => clearTimeout(timer);
}

/**
 * Seconds left of a rate limit, and `start(seconds)` to (re)start it from a fresh `retry_after`.
 * Disable the control while `left > 0`; it re-enables itself at 0.
 */
export function useRetryAfter(initial: number | string | null = 0) {
  const [run, setRun] = useState(() => ({ seconds: retrySeconds(initial), n: 0 }));
  const [left, setLeft] = useState(run.seconds);
  useEffect(() => {
    if (run.seconds <= 0) {
      setLeft(0);
      return;
    }
    return runCountdown(run.seconds, setLeft);
  }, [run]);
  const start = useCallback((seconds: number) => setRun((r) => ({ seconds: retrySeconds(seconds), n: r.n + 1 })), []);
  return [left, start] as const;
}
