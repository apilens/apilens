"use client";

import { type KeyboardEvent, type MouseEvent, type PointerEvent, useId, useState } from "react";
import { CHAR_PX, ChartAxis, ChartCursor, ChartFocus, ChartSelection, ChartTip, FALLBACK_W, PLOT_H, barSlots, useMeasuredWidth } from "@/components/explore/chart-parts";
import { niceMax } from "@/lib/consumers";
import { bucketAt, chartTickIndices, moveBucket } from "@/lib/explore-timeline";
import type { TraceHistogram } from "@/lib/identity";
import { type TracesQuery, bucketLabel, bucketName, bucketRange, durationCaption, pickBucket, selectedBuckets } from "@/lib/traces";

/** The shortest bar of a bucket that is not empty, in px. */
const BAR_MIN = 2;
/** The API's bucket bounds, for the bars drawn before it answers, and their heights (Figma 647:1914). */
const BOUNDS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000];
const BONES = [10, 15, 20, 26, 33, 43, 54, 58, 47, 45, 34, 26, 18, 13, 11, 9];
const BONE_BUCKETS = BOUNDS.map((min, i) => ({ min_ms: min, max_ms: BOUNDS[i + 1] ?? null }));

/**
 * How long the stored traces took, drawn as Explore's status timeline is (chart-parts.tsx): the
 * legend row with the totals on the right, a 60px plot of one bar per bucket of the API's answer,
 * and the bucket labels under it. Hover shows the bucket under the muted cursor with its count.
 * The chart ignores the duration filter, so the selected bars are highlighted among the others as
 * Explore highlights a range; clicking a bar filters to exactly its bucket, and clicking the only
 * selected one clears the filter. Keyboard: arrows pick a bar, Enter or Space filters to it.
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
  const id = useId();
  const [ref, measured] = useMeasuredWidth<HTMLDivElement>();
  const w = measured ?? FALLBACK_W;
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const [focus, setFocus] = useState<number | null>(null);

  const all = histogram?.buckets ?? [];
  // Empty buckets past the slowest trace only stretch the chart: keep one after it, and at least 8.
  const last = all.reduce((at, b, i) => (b.traces > 0 ? i : at), -1);
  const buckets = all.slice(0, Math.min(all.length, Math.max(last + 2, 8)));
  const marks = percentileBuckets(all, [0.5, 0.95]);
  const on = selectedBuckets(q, buckets);
  const lo = on.indexOf(true);
  const hi = on.lastIndexOf(true);

  // While the chart is read (and again after each pick) the plot stays, with quiet bars in it, so
  // the keyboard's focus stays on it.
  const loading = !histogram;
  const count = loading ? BOUNDS.length : buckets.length;
  const { slot, barW } = barSlots(count, w);
  const top = niceMax(Math.max(1, ...buckets.map((b) => b.traces)));
  const labels = (loading ? BONE_BUCKETS : buckets).map(bucketLabel);
  const ticks = chartTickIndices(count, slot, Math.max(0, ...labels.map((l) => l.length)) * CHAR_PX).map((i) => ({ index: i, label: labels[i] }));
  const focused = focus !== null && focus < count ? focus : null;

  const pick = (i: number) => {
    if (loading || !buckets[i]?.traces) return;
    onChange(pickBucket(q, buckets, i));
  };
  const pos = (e: PointerEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || loading || count === 0) return;
    if (e.key === "Escape" && focused !== null) {
      e.preventDefault();
      setFocus(null);
      return;
    }
    if ((e.key === "Enter" || e.key === " ") && focused !== null) {
      e.preventDefault();
      pick(focused);
      return;
    }
    const next = moveBucket(e.key, focused ?? (lo >= 0 ? lo : count - 1), count);
    if (next === null) return;
    e.preventDefault();
    setFocus(next);
  };

  const tipIndex = loading ? null : (focused ?? hover?.i ?? null);
  const tipAt = focused !== null ? { x: (focused + 0.5) * slot, y: PLOT_H / 2 } : hover;
  const tip = tipIndex !== null ? buckets[tipIndex] : undefined;
  const mark = (i: number) => [marks[0] === i ? "p50" : "", marks[1] === i ? "p95" : ""].filter(Boolean).join(", ");

  return (
    <section className="exc" aria-labelledby={`${id}-title`} aria-busy={(loading && !failed) || undefined}>
      {/* Explore's legend row: what the bars are on the left, the totals on the right. */}
      <div className="exc-legend">
        <div className="exc-legend__levels">
          <h2 id={`${id}-title`} className="exc-legend__item">
            <span className="exc-dot exc-dot--2xx" aria-hidden="true" />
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
            {marks[0] >= 0 ? (
              <>
                <span className="exc-legend__sep"> · </span>p50 <span className="exc-legend__n">{bucketLabel(all[marks[0]])}</span>
              </>
            ) : null}
            {marks[1] >= 0 ? (
              <>
                <span className="exc-legend__sep"> · </span>p95 <span className="exc-legend__n">{bucketLabel(all[marks[1]])}</span>
              </>
            ) : null}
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
      ) : (
        <>
          <div
            className={`exc-plot trx-plot${loading ? " is-loading" : ""}`}
            ref={ref}
            title={loading || tipIndex !== null ? undefined : "Click a bar to filter by its duration"}
            role="group"
            tabIndex={0}
            aria-label={loading ? "Trace duration, loading" : `Trace duration: ${durationCaption(q, matching, histogram.total)}`}
            aria-describedby={`${id}-hint`}
            data-measured={measured ?? undefined}
            onPointerMove={(e) => {
              if (count) setHover({ i: bucketAt(pos(e).x, w, count), ...pos(e) });
            }}
            onPointerLeave={() => setHover(null)}
            onClick={(e) => {
              if (!count) return;
              setFocus(null);
              pick(bucketAt(pos(e).x, w, count));
            }}
            onKeyDown={onKeyDown}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setFocus(null);
            }}
          >
            <svg width={w} height={PLOT_H} viewBox={`0 0 ${w} ${PLOT_H}`} aria-hidden="true" focusable="false">
              {tipIndex !== null && tipIndex < count ? <ChartCursor index={tipIndex} slot={slot} /> : null}
              {loading
                ? BONES.map((h, i) => <rect key={BOUNDS[i]} className="trx-bone-bar" x={i * slot} y={PLOT_H - h} width={barW} height={h} />)
                : buckets.map((b, i) => {
                    if (!b.traces) return null;
                    const h = Math.max(BAR_MIN, (b.traces / top) * PLOT_H);
                    return <rect key={b.min_ms} className="exc-ok" data-bucket={i} x={i * slot} y={PLOT_H - h} width={barW} height={h} />;
                  })}
              {!loading && lo >= 0 ? <ChartSelection lo={lo} hi={hi} slot={slot} /> : null}
              {focused !== null && !loading ? <ChartFocus index={focused} slot={slot} /> : null}
            </svg>
            {tip && tipAt && tipIndex !== null ? (
              <ChartTip at={tipAt} width={w}>
                <p className="exc-tip__when">{bucketRange(tip)}</p>
                <p className="exc-tip__row">
                  <span className="exc-dot exc-dot--2xx" />
                  <span className="exc-tip__lv">Traces</span>
                  <span className="exc-tip__n">{tip.traces.toLocaleString("en-US")}</span>
                </p>
                {mark(tipIndex) ? (
                  <p className="exc-tip__row">
                    <span className="exc-tip__lv">Percentile</span>
                    <span className="exc-tip__n">{mark(tipIndex)}</span>
                  </p>
                ) : null}
              </ChartTip>
            ) : null}
          </div>
          <ChartAxis ticks={ticks} slot={slot} />
        </>
      )}
      <p id={`${id}-hint`} className="ex-sr">
        Click a bar to show only the traces of its duration, and click it again to show them all. With the keyboard, arrow keys pick a bar and Enter filters to it.
      </p>
      <p className="ex-sr" aria-live="polite">
        {focused !== null && buckets[focused] ? `${bucketName(buckets[focused])}${on[focused] ? ", selected" : ""}` : ""}
      </p>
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
