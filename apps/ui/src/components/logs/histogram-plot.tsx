"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { HISTOGRAM_LEVELS, type HistogramBar, type LogsQuery, logsHref } from "@/lib/logs";

/**
 * The histogram's bars. A bar zooms the list to its bucket; dragging across bars zooms to the
 * buckets dragged over, shaded while the pointer moves. The bars stay links, so the keyboard and a
 * page without script still zoom one bucket at a time.
 */
export function HistogramPlot({ project, query: q, bars }: { project: string; query: LogsQuery; bars: readonly HistogramBar[] }) {
  const router = useRouter();
  const [brush, setBrush] = useState<{ from: number; to: number } | null>(null);
  const dragged = useRef(false);
  const peak = Math.max(1, ...bars.map((b) => b.total));
  const indexAt = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-i]");
    return el ? Number(el.dataset.i) : null;
  };
  const low = brush ? Math.min(brush.from, brush.to) : -1;
  const high = brush ? Math.max(brush.from, brush.to) : -1;
  return (
    <div
      className="lg-hist__plot"
      role="list"
      aria-label="Logs per time bucket"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const i = indexAt(e.clientX, e.clientY);
        dragged.current = false;
        if (i !== null) setBrush({ from: i, to: i });
      }}
      onPointerMove={(e) => {
        if (!brush || !(e.buttons & 1)) return;
        const i = indexAt(e.clientX, e.clientY);
        if (i !== null && i !== brush.to) {
          dragged.current = true;
          setBrush({ ...brush, to: i });
        }
      }}
      onPointerUp={() => {
        if (brush && dragged.current && low !== high) router.push(logsHref(project, q, { from: bars[low].from, to: bars[high].to }), { scroll: false });
        setBrush(null);
      }}
      onPointerLeave={() => setBrush(null)}
      onClickCapture={(e) => {
        // A drag ends in a click on the last bar: it already zoomed to the whole drag.
        if (dragged.current) e.preventDefault();
      }}
    >
      {bars.map((b, i) => (
        <Link
          key={b.from}
          role="listitem"
          className={`lg-hist__bar${i >= low && i <= high ? " lg-hist__bar--brushed" : ""}`}
          data-i={i}
          draggable={false}
          href={logsHref(project, q, { from: b.from, to: b.to })}
          scroll={false}
          title={`${b.total} logs${b.total ? `: ${HISTOGRAM_LEVELS.filter((l) => b.counts[l]).map((l) => `${b.counts[l]} ${l}`).join(", ")}` : ""}. Zoom in, or drag across bars.`}
          aria-label={`${b.total} logs from ${b.from}`}
        >
          <span className="lg-hist__stack" style={{ height: `${(b.total / peak) * 100}%` }}>
            {HISTOGRAM_LEVELS.map((l) => (b.counts[l] ? <span key={l} className={`lg-hist__seg lg-hist__seg--${l}`} style={{ flexGrow: b.counts[l] }} /> : null))}
          </span>
        </Link>
      ))}
    </div>
  );
}
