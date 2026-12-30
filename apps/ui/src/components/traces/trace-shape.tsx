"use client";

import { type MouseEvent, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatLatency } from "@/lib/traffic";
import type { TraceShape } from "@/lib/identity";
import { spanTitle } from "@/lib/span-title";
import { type ShapeSegment, shapeSegments } from "@/lib/trace-shape";
import { serviceColour } from "./trace-table";

/** What a span did, in plain words: its dependency first (database, HTTP…), else its kind. */
const DEP_WORDS: Record<string, string> = { db: "database query", http: "HTTP call", cache: "cache", queue: "queue", other: "call" };
const KIND_WORDS: Record<string, string> = { server: "request", client: "call", internal: "code", producer: "send", consumer: "receive" };

/**
 * The trace list's Timeline cell: the trace's spans over its duration as one bar, each stretch in
 * the colour of the service doing the work then (lib/trace-shape.ts). Hovering a stretch shows its
 * service, what the span is, and how long it took; a click opens the row's trace, as the row does.
 * `shape` is undefined while it is read and null when the trace's spans could not be read.
 */
export function TraceShapeBar({ shape, durationMs }: { shape: TraceShape | null | undefined; durationMs: number }) {
  const segments = useMemo(() => (shape ? shapeSegments(shape.spans, Math.max(durationMs, shape.duration_ms)) : []), [shape, durationMs]);
  const [hover, setHover] = useState<{ seg: ShapeSegment; x: number; y: number } | null>(null);
  const bar = useRef<HTMLDivElement>(null);

  if (shape === undefined) return <span className="trx-shape trx-shape--loading" aria-hidden="true" />;
  if (shape === null || segments.length === 0) return <span className="trx-none">–</span>;

  const open = (e: MouseEvent) => {
    // The bar sits above the row's link to take the hover; a click still opens the row.
    const link = (e.currentTarget as HTMLElement).closest("tr")?.querySelector<HTMLAnchorElement>("a.trx-link");
    if (!link) return;
    e.preventDefault();
    link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey }));
  };

  const services = [...new Set(shape.spans.map((s) => s.service).filter(Boolean))];
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the row's own link is the keyboard way in; this only mirrors it for the mouse.
    // biome-ignore lint/a11y/noStaticElementInteractions: as above.
    <div
      ref={bar}
      className="trx-shape"
      role="img"
      aria-label={`Timeline: ${services.join(", ") || "spans"}${shape.truncated ? ", first spans only" : ""}`}
      onClick={open}
      onMouseLeave={() => setHover(null)}
    >
      {segments.map((seg) => (
        <span
          key={`${seg.from}-${seg.span?.span_id ?? "gap"}`}
          className={`trx-shape__seg${seg.span ? "" : " is-gap"}${seg.span?.error ? " is-error" : ""}`}
          style={{ left: `${seg.from * 100}%`, width: `${Math.max(0, (seg.to - seg.from) * 100)}%`, ...(seg.span ? { background: serviceColour(seg.span.service || "?") } : {}) }}
          onMouseEnter={(e) => {
            if (!seg.span) return setHover(null);
            const r = e.currentTarget.getBoundingClientRect();
            setHover({ seg, x: r.left + r.width / 2, y: r.top });
          }}
        />
      ))}
      {hover?.seg.span ? <ShapeCard seg={hover.seg} x={hover.x} y={hover.y} /> : null}
    </div>
  );
}

function ShapeCard({ seg, x, y }: { seg: ShapeSegment; x: number; y: number }) {
  const s = seg.span;
  if (!s) return null;
  const what = DEP_WORDS[s.dep_kind] || KIND_WORDS[s.kind] || s.kind;
  return createPortal(
    <div className="ah ah-pop trx-shape__card" role="tooltip" style={{ left: x, top: y }}>
      <p className="trx-shape__who">
        <span className="trx-shape__dot" style={{ background: serviceColour(s.service || "?") }} aria-hidden="true" />
        <strong>{s.service || "Unknown service"}</strong>
        {what ? <span className="trx-shape__what"> ({what})</span> : null}
      </p>
      <p className="trx-shape__name" title={s.name}>
        {spanTitle(s.name).title}
      </p>
      <p className="trx-shape__dur">
        {formatLatency(s.duration_ms)}
        {s.error ? <span className="trx-shape__err"> · failed</span> : null}
      </p>
    </div>,
    document.body,
  );
}
