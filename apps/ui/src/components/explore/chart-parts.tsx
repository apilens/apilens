"use client";

import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

// The bar chart's pieces, shared by Explore's status timeline (status-chart.tsx) and the Traces
// duration chart (traces/duration-chart.tsx), so both draw from one geometry: a 60px plot of bars
// 2px apart with square corners, the hover band, the selection, the keyboard focus ring, the
// floating tooltip and the axis row under the plot. Classes are explore.css's .exc-*.

/** The plot's height, in px (Figma 219:7511). */
export const PLOT_H = 60;
/** The space between two bars, in px. */
export const BAR_GAP = 2;
/** Before the plot is measured (server render). */
export const FALLBACK_W = 960;
/** Rough width of one 12px mono-ish character, to thin ticks as recharts measures them. */
export const CHAR_PX = 7;

/** The width each of `count` bars takes in a plot `width` wide (`slot`, gap included) and the bar's own. */
export function barSlots(count: number, width: number): { slot: number; barW: number } {
  const slot = count ? (width + BAR_GAP) / count : width;
  return { slot, barW: Math.max(1, slot - BAR_GAP) };
}

/** The element's width, read before paint and on every resize; null until it is measured. */
export function useMeasuredWidth<T extends HTMLElement>() {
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

/** The muted band behind the bar under the pointer (or the keyboard), drawn before the bars. */
export const ChartCursor = ({ index, slot }: { index: number; slot: number }) => <rect className="exc-cursor" x={index * slot} y={0} width={slot} height={PLOT_H} />;

/** The highlighted bars `lo`..`hi`, drawn over them. */
export const ChartSelection = ({ lo, hi, slot }: { lo: number; hi: number; slot: number }) => <rect className="exc-sel" x={lo * slot} y={0} width={(hi - lo + 1) * slot} height={PLOT_H} />;

/** The keyboard's bar: a ring inside its slot. */
export const ChartFocus = ({ index, slot }: { index: number; slot: number }) => <rect className="exc-focus" x={index * slot + 1} y={1} width={Math.max(1, slot - 2)} height={PLOT_H - 2} />;

/**
 * The bar's tooltip (Figma "Timeline hover"), the shared tip popover: it follows the pointer 10px
 * right and below, flipping left to stay inside the plot.
 */
export function ChartTip({ at, width, children }: { at: { x: number; y: number }; width: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const tw = ref.current?.offsetWidth ?? 0;
    setLeft(at.x + 10 + tw > width ? Math.max(0, at.x - 10 - tw) : at.x + 10);
  }, [at.x, width]);
  return (
    <div ref={ref} className="ah-pop ah-pop--tip exc-tip" aria-hidden="true" style={{ left: left ?? 0, top: at.y + 10, visibility: left === null ? "hidden" : undefined }}>
      {children}
    </div>
  );
}

/** The axis row under the plot: each tick's label centred under its bar. */
export function ChartAxis({ ticks, slot }: { ticks: readonly { index: number; label: string }[]; slot: number }) {
  return (
    <div className="exc-axis" aria-hidden="true">
      {ticks.map((t) => (
        <span key={t.index} className="exc-tick" style={{ left: (t.index + 0.5) * slot - BAR_GAP / 2 }}>
          {t.label}
        </span>
      ))}
    </div>
  );
}
