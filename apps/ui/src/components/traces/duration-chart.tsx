"use client";

import { type CSSProperties, useEffect, useRef } from "react";
import type { TraceHistogram } from "@/lib/identity";
import { type TracesQuery, bucketLabel, bucketName, durationCaption, pickBucket, selectedBuckets } from "@/lib/traces";
import { compactCount } from "@/lib/explore-query";

/** The tallest bar, and the shortest of a bucket that is not empty, in px (Figma 637:322). */
const BAR_MAX = 60;
const BAR_MIN = 2;
/** The API's bucket bounds, for the bars drawn before it answers, and their heights (Figma 647:1914). */
const BOUNDS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000];
const BONES = [10, 15, 20, 26, 33, 43, 54, 58, 47, 45, 34, 26, 18, 13, 11, 9];

const barStyle = (height: number) => ({ "--h": `${height}px` }) as CSSProperties;

/**
 * How long the stored traces took: one bar per bucket of the API's answer. The chart ignores the
 * duration filter, so a selected bar stands among the others; picking one filters to exactly its
 * bucket, and picking the only selected one clears the filter.
 */
export function DurationChart({
  query: q,
  histogram,
  failed = false,
  matching,
  onChange,
  onRetry,
}: {
  query: TracesQuery;
  /** Null until it is read. */
  histogram: TraceHistogram | null;
  failed?: boolean;
  /** The list's total, null until it is known. */
  matching: number | null;
  onChange: (next: TracesQuery) => void;
  onRetry: () => void;
}) {
  const all = histogram?.buckets ?? [];
  // Empty buckets past the slowest trace only stretch the chart: keep one after it, and at least 8.
  const last = all.reduce((at, b, i) => (b.traces > 0 ? i : at), -1);
  const buckets = all.slice(0, Math.min(all.length, Math.max(last + 2, 8)));
  const marks = percentileBuckets(all, [0.5, 0.95]);
  const top = Math.max(1, ...buckets.map((b) => b.traces));
  const on = selectedBuckets(q, buckets);
  // Picking a bar reads the chart again, which takes the bar away: the focus returns to it after.
  const bars = useRef<HTMLDivElement>(null);
  const picked = useRef<number | null>(null);
  useEffect(() => {
    if (!histogram || picked.current === null) return;
    if (document.activeElement === document.body) bars.current?.querySelectorAll("button")[picked.current]?.focus({ preventScroll: true });
    picked.current = null;
  }, [histogram]);
  return (
    <section className="trx-chart" aria-labelledby="trx-chart-title" aria-busy={(!histogram && !failed) || undefined}>
      {/* Explore's legend row: what the bars are on the left, the totals on the right. */}
      <div className="exc-legend trx-chart__head">
        <div className="exc-legend__levels">
          <h2 id="trx-chart-title" className="exc-legend__item">
            <span className="trx-swatch" aria-hidden="true" />
            Trace duration
          </h2>
          {q.minMs || q.maxMs ? (
            <button type="button" className="exp-clear" onClick={() => onChange({ ...q, minMs: 0, maxMs: 0 })}>
              Clear duration
            </button>
          ) : null}
        </div>
        {histogram ? (
          <p className="exc-legend__sum">
            {durationCaption(q, matching, histogram.total)}
            {marks[0] >= 0 ? <span className="trx-pct"> · p50 {bucketLabel(all[marks[0]])}</span> : null}
            {marks[1] >= 0 ? <span className="trx-pct"> · p95 {bucketLabel(all[marks[1]])}</span> : null}
          </p>
        ) : null}
      </div>
      {failed ? (
        <div className="trx-chart__error" role="alert">
          <p>Couldn’t load trace durations.</p>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : histogram ? (
        <div ref={bars} className={`trx-bars${on.some(Boolean) ? " has-pick" : ""}`} role="group" aria-label="Trace duration">
          {buckets.map((b, i) => (
            // The button is the bar, stretched over its column; its name says the range and the count.
            <div key={b.min_ms} className="trx-bar">
              {marks[1] === i ? <span className="trx-mark trx-mark--p95">p95</span> : marks[0] === i ? <span className="trx-mark">p50</span> : null}
              <button
                type="button"
                className="trx-bar__fill"
                style={barStyle(b.traces ? Math.max(BAR_MIN, Math.round((b.traces / top) * BAR_MAX)) : 0)}
                aria-pressed={on[i]}
                aria-label={bucketName(b)}
                title={`${bucketLabel(b)}: ${b.traces < 100_000 ? b.traces.toLocaleString("en-US") : compactCount(b.traces)} traces`}
                disabled={b.traces === 0}
                onClick={() => {
                  picked.current = i;
                  onChange(pickBucket(q, buckets, i));
                }}
              />
              <span className="trx-bar__label" aria-hidden="true">
                {bucketLabel(b)}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="trx-bars" aria-hidden="true">
          {BOUNDS.map((min, i) => (
            <div key={min} className="trx-bar">
              <span className="trx-bar__fill is-bone" style={barStyle(BONES[i])} />
              <span className="trx-bar__label">{bucketLabel({ min_ms: min, max_ms: BOUNDS[i + 1] ?? null })}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** The bucket each share of the traces falls in (-1 when there are none): `[0.5, 0.95]` → p50, p95. */
export function percentileBuckets(buckets: readonly { traces: number }[], shares: readonly number[]): number[] {
  const total = buckets.reduce((n, b) => n + b.traces, 0);
  return shares.map((share) => {
    if (total === 0) return -1;
    let seen = 0;
    for (let i = 0; i < buckets.length; i++) {
      seen += buckets[i].traces;
      if (seen >= share * total) return i;
    }
    return buckets.length - 1;
  });
}
