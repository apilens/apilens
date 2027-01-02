"use client";

import { type KeyboardEvent, type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { niceMax } from "@/lib/consumers";
import { type DependenciesQuery, KINDS, chartLayers, count, ownCodeShareOf, shareText, timeSpent, timelineOf } from "@/lib/dependencies";
import { spanLabel } from "@/lib/explore";
import { type ChartPeriod, bucketAt, bucketSpan, chartPeriod, chartTick, chartTickIndices, formatInstant, isoSecond, moveBucket, selectionWindow, windowText } from "@/lib/explore-timeline";
import type { DependencyTimeseries } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { CHAR_PX, ChartAxis, ChartCursor, ChartFocus, ChartSelection, ChartTip, FALLBACK_W, PLOT_H, barSlots, useMeasuredWidth } from "../explore/chart-parts";

/** The plot while its first read is on its way: no bars, the same height. */
const EMPTY: DependencyTimeseries = {
  range: "1h",
  from: "",
  to: "",
  bucket_seconds: 60,
  totals: { requests: 0, request_ms: 0, db_ms: 0, http_ms: 0, cache_ms: 0, queue_ms: 0, other_ms: 0, app_ms: 0, calls: 0, errors: 0, total_ms: 0 },
  points: [],
};

/**
 * Where the request time went over the range, as Explore's status timeline (status-chart.tsx, Figma
 * 219:7511) draws requests: a legend row with the totals line, a 60px plot of stacked bars and the
 * time axis. Each bar is a bucket's summed time: own code in the muted colour at the bottom, the
 * dependency time in the accent on top; with a kind picked, only that kind is in the accent and the
 * other calls join own code. Drag across bars, or click one, then "Filter to selected range" zooms
 * the page (`onRange`); the keyboard does the same with the arrows, Shift, Enter and Escape.
 * `series` null is a failed read; "loading" draws the empty plot.
 */
export function DependencyTimeChart({
  series,
  dep,
  onRange,
  onRetry,
}: {
  series: DependencyTimeseries | null | "loading";
  dep: DependenciesQuery["dep"];
  onRange: (from: string, to: string) => void;
  onRetry: () => void;
}) {
  const tz = useTimeZone();
  const id = useId();
  const [ref, measured] = useMeasuredWidth<HTMLDivElement>();
  const w = measured ?? FALLBACK_W;
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const [sel, setSel] = useState<{ a: number; b: number; done: boolean; at: { x: number; y: number } } | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const drag = useRef<{ a: number; at: { x: number; y: number } } | null>(null);
  const menu = useRef<HTMLDivElement>(null);

  // The menu closes on Escape and on a click outside it, as Explore's.
  useEffect(() => {
    if (!sel?.done) return;
    const onDown = (e: globalThis.PointerEvent) => {
      const t = e.target as Element | null;
      if (menu.current?.contains(t) || t?.closest?.(".exc-plot")) return;
      setSel(null);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setSel(null);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [sel?.done]);

  if (series === null) {
    return (
      <div className="exc exc--error dpx-chart" role="alert">
        <span>Couldn’t load the chart just now. The dependencies below still work.</span>
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }

  const loading = series === "loading";
  const data = loading ? EMPTY : series;
  const timeline = timelineOf(data);
  const buckets = timeline.buckets ?? [];
  const points = data.points;
  const n = points.length;
  const kind = dep ? KINDS.find((k) => k.kind === dep) : undefined;
  const bars = points.map((p) => chartLayers(p, dep));
  const { slot, barW } = barSlots(n, w);
  const top = niceMax(Math.max(0, ...bars.map((b) => b.own + b.calls)));
  const first = n ? Date.parse(points[0].ts) : 0;
  const last = n ? Date.parse(points[n - 1].ts) : 0;
  const period: ChartPeriod = chartPeriod(Math.abs(last - first));
  const sample = n ? chartTick(first, period, tz) : "";
  const ticks = chartTickIndices(n, slot, sample.length * CHAR_PX);
  const words = { own: kind ? "Own code and other calls" : "Own code", calls: kind ? kind.label : "Dependencies" };

  const lo = sel ? Math.min(sel.a, sel.b) : 0;
  const hi = sel ? Math.max(sel.a, sel.b) : 0;
  const selWindow = sel?.done ? selectionWindow(timeline, lo, hi) : null;
  const apply = () => {
    setSel(null);
    if (selWindow) onRange(selWindow.from, selWindow.to);
  };

  const pos = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || n === 0) return;
    const p = pos(e);
    const i = bucketAt(p.x, w, n);
    drag.current = { a: i, at: p };
    setFocus(null);
    setSel({ a: i, b: i, done: false, at: p });
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = pos(e);
    const i = bucketAt(p.x, w, n);
    setHover(n ? { i, ...p } : null);
    const d = drag.current;
    if (d) setSel({ a: d.a, b: i, done: false, at: d.at });
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    setSel({ a: d.a, b: bucketAt(pos(e).x, w, n), done: true, at: d.at });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || n === 0) return;
    if (e.key === "Escape" && sel) {
      e.preventDefault();
      e.stopPropagation();
      setSel(null);
      return;
    }
    const current = focus ?? n - 1;
    const at = { x: (current + 0.5) * slot, y: PLOT_H / 2 };
    if (e.key === "Enter") {
      e.preventDefault();
      setSel(sel ? { ...sel, done: true } : { a: current, b: current, done: true, at });
      return;
    }
    const next = moveBucket(e.key, current, n);
    if (next === null) return;
    e.preventDefault();
    if (e.shiftKey) setSel((s) => ({ a: s?.a ?? current, b: next, done: false, at: s?.at ?? at }));
    else setSel(null);
    setFocus(next);
  };

  const tipIndex = sel ? null : (focus ?? hover?.i ?? null);
  const tipAt = focus !== null ? { x: (focus + 0.5) * slot, y: PLOT_H / 2 } : hover;
  const t = data.totals;
  const bucketText = (i: number) => {
    const { start, end } = bucketSpan(timeline, buckets[i]);
    const when = windowText(isoSecond(start), isoSecond(Math.ceil(end / 1000) * 1000), tz);
    return `${when}: ${words.own} ${timeSpent(bars[i].own)}, ${words.calls} ${timeSpent(bars[i].calls)}`;
  };

  return (
    <section className="exc dpx-chart" aria-label="Request time over time" aria-busy={loading || undefined}>
      <div className="exc-legend">
        <div className="exc-legend__levels">
          <p className="exc-legend__item">
            <span className="exc-dot dpx-dot--own" aria-hidden="true" />
            <span className="exc-legend__lv">{words.own}</span>
          </p>
          <p className="exc-legend__item">
            <span className="exc-dot dpx-dot--calls" aria-hidden="true" />
            <span className="exc-legend__lv">{words.calls}</span>
          </p>
        </div>
        {loading ? null : (
          <p className="exc-legend__sum">
            <span className="exc-legend__n">{count(t.requests)}</span> {t.requests === 1 ? "request" : "requests"}
            <span className="exc-legend__sep"> · </span>
            <span className="exc-legend__n">{timeSpent(t.request_ms)}</span> request time
            <span className="exc-legend__sep"> · </span>
            <span className="exc-legend__n">{shareText(ownCodeShareOf(t), 0)}</span> own code
          </p>
        )}
      </div>
      <div
        className="exc-plot"
        ref={ref}
        title={sel || tipIndex !== null ? undefined : "Drag across the chart to zoom"}
        role="group"
        tabIndex={0}
        aria-label={loading ? "Request time over time, loading" : `Request time over time: ${timeSpent(t.request_ms)} from ${windowText(timeline.from, timeline.to, tz)}`}
        aria-describedby={`${id}-hint`}
        data-measured={measured ?? undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          drag.current = null;
          setSel(null);
        }}
        onPointerLeave={() => setHover(null)}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node) || menu.current?.contains(e.relatedTarget as Node)) return;
          setFocus(null);
          if (!sel?.done) setSel(null);
        }}
      >
        <svg width={w} height={PLOT_H} viewBox={`0 0 ${w} ${PLOT_H}`} aria-hidden="true" focusable="false">
          {tipIndex !== null && tipIndex < n ? <ChartCursor index={tipIndex} slot={slot} /> : null}
          {bars.map((b, i) => {
            const own = top > 0 ? (b.own / top) * PLOT_H : 0;
            const calls = top > 0 ? (b.calls / top) * PLOT_H : 0;
            return (
              <g key={points[i].ts} data-bucket={i}>
                {own > 0 ? <rect className="dpx-own" x={i * slot} y={PLOT_H - own} width={barW} height={own} /> : null}
                {calls > 0 ? <rect className="dpx-calls" x={i * slot} y={PLOT_H - own - calls} width={barW} height={calls} /> : null}
              </g>
            );
          })}
          {sel ? <ChartSelection lo={lo} hi={hi} slot={slot} /> : null}
          {focus !== null && focus < n ? <ChartFocus index={focus} slot={slot} /> : null}
        </svg>
        {tipIndex !== null && tipAt && points[tipIndex] ? (
          <ChartTip at={tipAt} width={w}>
            <p className="exc-tip__when">{spanLabel(bucketSpan(timeline, buckets[tipIndex]).start, bucketSpan(timeline, buckets[tipIndex]).end, tz)}</p>
            <p className="exc-tip__row">
              <span className="exc-tip__lv">Requests</span>
              <span className="exc-tip__n">{count(points[tipIndex].requests)}</span>
            </p>
            <p className="exc-tip__row">
              <span className="exc-dot dpx-dot--own" />
              <span className="exc-tip__lv">{words.own}</span>
              <span className="exc-tip__n">{timeSpent(bars[tipIndex].own)}</span>
            </p>
            <p className="exc-tip__row">
              <span className="exc-dot dpx-dot--calls" />
              <span className="exc-tip__lv">{words.calls}</span>
              <span className="exc-tip__n">{timeSpent(bars[tipIndex].calls)}</span>
            </p>
          </ChartTip>
        ) : null}
        {selWindow && sel ? (
          <div
            ref={menu}
            className="ah-pop exc-menu"
            role="menu"
            aria-label="Selected range"
            style={{ left: Math.max(0, Math.min(sel.at.x, w - 240)), top: sel.at.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <p className="exc-menu__label">
              <span>{formatInstant(selWindow.from, { tz, withDay: true })}</span>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 8h10M9 4l4 4-4 4" />
              </svg>
              <span>{formatInstant(selWindow.to, { tz, withDay: true })}</span>
            </p>
            <hr />
            <button type="button" role="menuitem" className="exc-menu__item" onClick={apply}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" />
              </svg>
              Filter to selected range
            </button>
          </div>
        ) : null}
      </div>
      <ChartAxis ticks={ticks.map((i) => ({ index: i, label: chartTick(Date.parse(points[i].ts), period, tz) }))} slot={slot} />
      <p id={`${id}-hint`} className="ex-sr">
        Drag across bars, or click one, to select a time range, then Filter to selected range. With the keyboard, arrow keys pick a bar, Shift with the arrows selects
        several, Enter opens the menu, and Escape cancels.
      </p>
      <p className="ex-sr" aria-live="polite">
        {selWindow ? `Selected ${windowText(selWindow.from, selWindow.to, tz)}.` : focus !== null && buckets[focus] ? bucketText(focus) : ""}
      </p>
    </section>
  );
}
