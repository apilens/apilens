"use client";

import { Fragment, type KeyboardEvent, type PointerEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { formatCount, niceMax } from "@/lib/consumers";
import { linePath } from "@/lib/chart-line";
import { spanLabel } from "@/lib/explore";
import { compactCount } from "@/lib/explore-query";
import { type ChartPeriod, bucketAt, bucketSpan, chartPeriod, chartTick, chartTickIndices, formatInstant, isoSecond, moveBucket, type SummaryPart, selectionWindow, timelineTotals, windowText } from "@/lib/explore-timeline";
import type { RequestTimeline } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { formatLatency } from "@/lib/traffic";

// Geometry from the Figma (5.1 Final · Explore, Status timeline 219:7511): a legend row, then a
// 60px plot of stacked bars 2px apart with square corners, then the time axis in its own row.
const PLOT_H = 60;
/** With latency over it (Figma 3.26, Chart · requests and latency 814:586): room for two scales. */
const PLOT_H_LATENCY = 120;
/** The space between two bars, in px. */
const BAR_GAP = 2;
/** Before the plot is measured (server render). */
const FALLBACK_W = 960;
/** Rough width of one 12px mono-ish character, to thin ticks as recharts measures them. */
const CHAR_PX = 7;

/** Bottom up, as the Figma stacks them: success, warning, then error on top. */
const LAYERS = [
  { key: "successful", cls: "2xx", level: "Success", id: "success", code: "2–3xx", className: "exc-ok" },
  { key: "client_errors", cls: "4xx", level: "Warning", id: "warning", code: "4xx", className: "exc-4xx" },
  { key: "server_errors", cls: "5xx", level: "Error", id: "error", code: "5xx", className: "exc-5xx" },
] as const;

/** A level in the legend: its count (as the Level facet counts it; null while loading) and whether the filter holds it. */
export type LegendLevel = { count: number | null; state: "on" | "partial" | "off" };

type Layer = (typeof LAYERS)[number]["cls"];

function useMeasuredWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(Math.max(1, Math.round(el.getBoundingClientRect().width)));
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * Explore's status timeline (Figma 219:7511): a legend of the levels with their totals and the
 * totals line on the right (Figma 630:11790), a 60px plot of stacked bars (success in the accent at the bottom, then
 * warning, then error on top) and the time axis under it. Hover shows the bucket under a muted
 * cursor with its counts; drag across bars, or click one, highlights a range and opens the
 * "Filter requests to selected range" menu where the drag started (`onRange`). Keyboard: arrows
 * pick a bar, Shift with them selects several, Enter opens the menu, Esc cancels.
 *
 * With `latency` the plot is 120px, requests read on a scale at the left, and p95 is a line over
 * the bars on its own scale at the right, so failures and speed compare at the same moment.
 */
export function StatusChart({
  timeline,
  shown,
  onRange,
  levels,
  onLevel,
  summary,
  latency,
}: {
  timeline: RequestTimeline | null;
  shown: ReadonlySet<Layer>;
  onRange: (from: string, to: string) => void;
  /** The legend's levels, by id; without them the legend counts the timeline and cannot filter. */
  levels?: Record<"success" | "warning" | "error", LegendLevel>;
  /** Adds or removes a level from the filter, as the Level facet's checkbox does. */
  onLevel?: (level: "success" | "warning" | "error") => void;
  /** The totals line ("62,293 requests · 1.23% errors"), right-aligned in the legend row. */
  summary?: SummaryPart[] | null;
  /** p95 in ms per bucket, null where nothing was requested; null as a whole when it could not be read. */
  latency?: readonly (number | null)[] | null;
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

  // The menu closes on Esc and on a click outside it (ChartHighlightActions.tsx:104-111).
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

  if (timeline === null) {
    return (
      <div className="exc exc--error" role="status">
        Couldn’t load the chart just now. The requests below still work.
      </div>
    );
  }

  const buckets = timeline.buckets ?? [];
  const count = buckets.length;
  const layers = LAYERS.filter((l) => shown.has(l.cls));
  const slot = count ? (w + BAR_GAP) / count : w;
  const barW = Math.max(1, slot - BAR_GAP);
  const sums = timelineTotals(timeline);
  const top = niceMax(Math.max(0, ...buckets.map((b) => layers.reduce((n, l) => n + Math.max(0, b[l.key]), 0))));
  const plotH = latency === undefined ? PLOT_H : PLOT_H_LATENCY;
  const slowest = niceMax(Math.max(0, ...(latency ?? []).map((v) => v ?? 0)));
  const line = latency ? linePath(latency, slowest, slot, barW, plotH) : "";
  const first = count ? Date.parse(buckets[0].ts) : 0;
  const last = count ? Date.parse(buckets[count - 1].ts) : 0;
  const period: ChartPeriod = chartPeriod(Math.abs(last - first));
  const sample = count ? chartTick(first, period, tz) : "";
  const ticks = chartTickIndices(count, slot, sample.length * CHAR_PX);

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
    if (e.button !== 0 || count === 0) return;
    const p = pos(e);
    const i = bucketAt(p.x, w, count);
    drag.current = { a: i, at: p };
    setFocus(null);
    setSel({ a: i, b: i, done: false, at: p });
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = pos(e);
    const i = bucketAt(p.x, w, count);
    setHover(count ? { i, ...p } : null);
    const d = drag.current;
    if (d) setSel({ a: d.a, b: i, done: false, at: d.at });
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    // The menu opens where the selection started (useChartHighlight.tsx:103-106).
    setSel({ a: d.a, b: bucketAt(pos(e).x, w, count), done: true, at: d.at });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || count === 0) return;
    if (e.key === "Escape" && sel) {
      e.preventDefault();
      e.stopPropagation();
      setSel(null);
      return;
    }
    const current = focus ?? count - 1;
    const at = { x: (current + 0.5) * slot, y: plotH / 2 };
    if (e.key === "Enter") {
      e.preventDefault();
      setSel(sel ? { ...sel, done: true } : { a: current, b: current, done: true, at });
      return;
    }
    const next = moveBucket(e.key, current, count);
    if (next === null) return;
    e.preventDefault();
    if (e.shiftKey) setSel((s) => ({ a: s?.a ?? current, b: next, done: false, at: s?.at ?? at }));
    else setSel(null);
    setFocus(next);
  };

  const total = buckets.reduce((n, b) => n + b.requests, 0);
  const tipIndex = sel ? null : (focus ?? hover?.i ?? null);
  const tipAt = focus !== null ? { x: (focus + 0.5) * slot, y: plotH / 2 } : hover;

  return (
    <section className={`exc${latency === undefined ? "" : " exc--latency"}`} aria-label={latency ? "Requests and p95 latency over time" : "Requests over time"}>
      <div className="exc-legend">
        <div className="exc-legend__levels" role={onLevel ? "group" : undefined} aria-label={onLevel ? "Filter by level" : undefined}>
        {(onLevel ? LAYERS : layers).map((l) => {
          const n = levels?.[l.id].count ?? sums[l.key];
          const body = (
            <>
              <span className={`exc-dot exc-dot--${l.cls}`} aria-hidden="true" />
              <span className="exc-legend__lv">{l.level}</span>
              <span className="exc-legend__n">{compactCount(n)}</span>
            </>
          );
          if (!onLevel) {
            return (
              <p key={l.key} className="exc-legend__item" title={`${n.toLocaleString("en-US")} requests`}>
                {body}
              </p>
            );
          }
          // Clicking a level adds it to the Level filter or takes it out (as its facet checkbox);
          // while some level is picked, the others are dimmed.
          const state = levels?.[l.id].state ?? "off";
          const filtered = Object.values(levels ?? {}).some((v) => v.state !== "off");
          const on = filtered && state !== "off";
          return (
            <button
              key={l.key}
              type="button"
              className={`exc-legend__item${filtered && !on ? " is-off" : ""}`}
              aria-pressed={on}
              title={`${n.toLocaleString("en-US")} requests · ${on ? `click to remove ${l.level} from the filter` : filtered ? `click to add ${l.level} to the filter` : `click to show only ${l.level}`}`}
              onClick={() => onLevel(l.id)}
            >
              {body}
            </button>
          );
        })}
        {latency === undefined ? null : (
          <p className="exc-legend__item">
            {latency ? <span className="exc-key" aria-hidden="true" /> : null}
            {latency ? "p95 latency" : "p95 latency couldn’t load just now"}
          </p>
        )}
        </div>
        {summary ? (
          <p className="exc-legend__sum">
            {summary.map((p, i) => (
              <Fragment key={p.word}>
                {i > 0 ? <span className="exc-legend__sep"> · </span> : null}
                <span className="exc-legend__n">{p.n}</span> {p.word}
              </Fragment>
            ))}
          </p>
        ) : null}
      </div>
      <div
        className="exc-plot"
        ref={ref}
        title={sel || tipIndex !== null ? undefined : "Drag across the chart to zoom"}
        role="group"
        tabIndex={0}
        aria-label={`Requests over time: ${formatCount(total)} ${total === 1 ? "request" : "requests"} from ${windowText(timeline.from, timeline.to, tz)}`}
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
        {latency === undefined ? null : <Scale side="left" top={top} format={compactCount} />}
        {latency ? <Scale side="right" top={slowest} format={formatLatency} /> : null}
        <svg width={w} height={plotH} viewBox={`0 0 ${w} ${plotH}`} aria-hidden="true" focusable="false">
          {latency === undefined ? null : [0, 0.5, 1].map((f) => <line key={f} className="exc-grid" x1={0} x2={w} y1={f * plotH} y2={f * plotH} />)}
          {tipIndex !== null && tipIndex < count ? <rect className="exc-cursor" x={tipIndex * slot} y={0} width={slot} height={plotH} /> : null}
          {buckets.map((b, i) => {
            let y = plotH;
            return (
              <g key={b.ts} data-bucket={i}>
                {layers.map((l) => {
                  const v = Math.max(0, b[l.key]);
                  if (!v) return null;
                  const h = (v / top) * plotH;
                  y -= h;
                  return <rect key={l.key} className={l.className} x={i * slot} y={y} width={barW} height={h} />;
                })}
              </g>
            );
          })}
          {line ? <path className="exc-line exc-line--edge" d={line} /> : null}
          {line ? <path className="exc-line" d={line} /> : null}
          {sel ? <rect className="exc-sel" x={lo * slot} y={0} width={(hi - lo + 1) * slot} height={plotH} /> : null}
          {focus !== null && focus < count ? <rect className="exc-focus" x={focus * slot + 1} y={1} width={Math.max(1, slot - 2)} height={plotH - 2} /> : null}
        </svg>
        {tipIndex !== null && tipAt && buckets[tipIndex] ? <Tip timeline={timeline} index={tipIndex} at={tipAt} width={w} layers={layers.map((l) => l.cls)} p95={latency?.[tipIndex]} /> : null}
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
              Filter requests to selected range
            </button>
          </div>
        ) : null}
      </div>
      <div className="exc-axis" aria-hidden="true">
        {ticks.map((i) => (
          <span key={i} className="exc-tick" style={{ left: (i + 0.5) * slot - BAR_GAP / 2 }}>
            {chartTick(Date.parse(buckets[i].ts), period, tz)}
          </span>
        ))}
      </div>
      <p id={`${id}-hint`} className="ex-sr">
        Drag across bars, or click one, to select a time range, then Filter requests to selected range. With the keyboard, arrow keys pick a bar, Shift with the
        arrows selects several, Enter opens the menu, and Escape cancels.
      </p>
      <p className="ex-sr" aria-live="polite">
        {selWindow ? `Selected ${windowText(selWindow.from, selWindow.to, tz)}.` : focus !== null && buckets[focus] ? `${bucketWords(timeline, focus, tz)}${latency?.[focus] == null ? "" : `, p95 ${formatLatency(latency[focus])}`}` : ""}
      </p>
    </section>
  );
}

/** A scale beside the plot: its top, middle and zero. The middle is left out where it isn't a whole number. */
function Scale({ side, top, format }: { side: "left" | "right"; top: number; format: (n: number) => string }) {
  return (
    <div className={`exc-scale exc-scale--${side}`} aria-hidden="true">
      <span>{format(top)}</span>
      <span>{top >= 2 ? format(top / 2) : ""}</span>
      <span>{format(0)}</span>
    </div>
  );
}

function bucketWords(t: RequestTimeline, i: number, tz: string): string {
  const b = (t.buckets ?? [])[i];
  const { start, end } = bucketSpan(t, b);
  return `${windowText(isoSecond(start), isoSecond(Math.ceil(end / 1000) * 1000), tz)}: ${formatCount(b.requests)} requests, ${formatCount(b.server_errors)} 5xx, ${formatCount(b.client_errors)} 4xx, ${formatCount(b.successful)} under 400`;
}

/**
 * The bar's tooltip (Figma "Timeline hover"): the bucket's span, its requests, then one row per
 * level (8px dot, name, count) in the legend's order. It follows the
 * pointer 10px right and below, flipping to stay inside the plot.
 */
function Tip({ timeline, index, at, width, layers, p95 }: { timeline: RequestTimeline; index: number; at: { x: number; y: number }; width: number; layers: Layer[]; p95?: number | null }) {
  const tz = useTimeZone();
  const ref = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const tw = ref.current?.offsetWidth ?? 0;
    setLeft(at.x + 10 + tw > width ? Math.max(0, at.x - 10 - tw) : at.x + 10);
  }, [at.x, width]);
  const b = (timeline.buckets ?? [])[index];
  if (!b) return null;
  const span = bucketSpan(timeline, b);
  return (
    <div ref={ref} className="ah-pop ah-pop--tip exc-tip" aria-hidden="true" style={{ left: left ?? 0, top: at.y + 10, visibility: left === null ? "hidden" : undefined }}>
      <p className="exc-tip__when">{spanLabel(span.start, span.end, tz)}</p>
      <p className="exc-tip__row">
        <span className="exc-tip__lv">Requests</span>
        <span className="exc-tip__n">{b.requests.toLocaleString("en-US")}</span>
      </p>
      {LAYERS.filter((l) => layers.includes(l.cls)).map((l) => (
        <p key={l.key} className="exc-tip__row">
          <span className={`exc-dot exc-dot--${l.cls}`} />
          <span className="exc-tip__lv">{l.level}</span>
          <span className="exc-tip__n">{b[l.key].toLocaleString("en-US")}</span>
        </p>
      ))}
      {p95 == null ? null : (
        <p className="exc-tip__row">
          <span className="exc-key" />
          <span className="exc-tip__lv">p95 latency</span>
          <span className="exc-tip__n">{formatLatency(p95)}</span>
        </p>
      )}
    </div>
  );
}
