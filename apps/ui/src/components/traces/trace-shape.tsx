"use client";

import { type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TraceShape } from "@/lib/identity";
import { SLICES, type ShapeSlice, shapeSlices } from "@/lib/trace-shape";
import { formatLatency } from "@/lib/traffic";
import { serviceColour } from "./trace-table";

/** The bar's width in px; each grid step is BAR_W / SLICES (Sentry's 200px over 40 steps). */
const BAR_W = 200;
const STEP_PX = BAR_W / SLICES;
/** A slice is never narrower than this, so a short hop can still be found and hovered. */
const MIN_PX = 3;
/** Moving across slices settles on one service this long after the first (Sentry's leading debounce). */
const SETTLE_MS = 100;

/**
 * The trace list's Timeline cell, as Sentry's trace breakdown: a flat strip of one slice per
 * service hop over the trace's own duration (lib/trace-shape.ts), each in its service's colour,
 * gaps left as the bare track. Hovering a slice lifts it and washes out the other services; its
 * card names the service and how long it ran. A click opens the row's trace, as the row does.
 * `shape` is undefined while it is read and null when its spans could not be read.
 */
export function TraceShapeBar({ shape, durationMs }: { shape: TraceShape | null | undefined; durationMs: number }) {
  const slices = useMemo(() => (shape ? shapeSlices(shape.spans, Math.max(durationMs, shape.duration_ms)) : []), [shape, durationMs]);
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  const settle = useRef(0);
  const lastLit = useRef(0);
  useEffect(() => () => window.clearTimeout(settle.current), []);

  if (shape === undefined) return <span className="trx-shape trx-shape--loading" aria-hidden="true" />;
  if (shape === null || slices.length === 0) return <span className="trx-none">–</span>;

  // The first service lights at once, a change after it waits SETTLE_MS (no flicker across slices).
  const light = (service: string) => {
    window.clearTimeout(settle.current);
    const now = Date.now();
    if (now - lastLit.current > SETTLE_MS) {
      lastLit.current = now;
      setLit(service);
    } else
      settle.current = window.setTimeout(() => {
        lastLit.current = Date.now();
        setLit(service);
      }, SETTLE_MS);
  };
  const leave = () => {
    window.clearTimeout(settle.current);
    setHover(null);
    setLit(null);
  };
  const open = (e: MouseEvent) => {
    // The bar sits above the row's link to take the hover; a click still opens the row.
    const link = (e.currentTarget as HTMLElement).closest("tr")?.querySelector<HTMLAnchorElement>("a.trx-link");
    if (!link) return;
    e.preventDefault();
    link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey }));
  };

  const services = [...new Set(slices.map((s) => s.service).filter(Boolean))];
  const shown = hover ? slices[hover.i] : null;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the row's own link is the keyboard way in; this only mirrors it for the mouse.
    // biome-ignore lint/a11y/noStaticElementInteractions: as above.
    <div className="trx-shape" role="img" aria-label={`Timeline: ${services.join(", ") || "spans"}${shape.truncated ? ", first spans only" : ""}`} onClick={open} onMouseLeave={leave}>
      {slices.map((s, i) => (
        <span
          key={`${s.service}-${s.start}-${i}`}
          className={`trx-shape__slice${lit && s.service !== lit ? " is-washed" : ""}${hover?.i === i ? " is-up" : ""}`}
          style={{ left: s.start * STEP_PX, width: Math.max(MIN_PX, (s.end - s.start) * STEP_PX), background: s.error ? "var(--chart-error)" : serviceColour(s.service || "?") }}
          onMouseEnter={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setHover({ i, x: r.left + r.width / 2, y: r.top });
            light(s.service);
          }}
        />
      ))}
      {shown && hover ? <ShapeCard slice={shown} x={hover.x} y={hover.y} /> : null}
    </div>
  );
}

/** Sentry's slice tooltip: the service in bold, then how long it really ran. */
function ShapeCard({ slice, x, y }: { slice: ShapeSlice; x: number; y: number }) {
  return createPortal(
    <div className="ah ah-pop trx-shape__card" role="tooltip" style={{ left: x, top: y }}>
      <p className="trx-shape__who">
        <span className="trx-shape__dot" style={{ background: slice.error ? "var(--chart-error)" : serviceColour(slice.service || "?") }} aria-hidden="true" />
        <strong>{slice.service || "Unknown service"}</strong>
      </p>
      <p className="trx-shape__dur">
        {formatLatency(slice.durationMs)}
        {slice.error ? <span className="trx-shape__failed"> · failed</span> : null}
      </p>
    </div>,
    document.body,
  );
}
