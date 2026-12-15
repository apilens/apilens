"use client";

import { formatBucket, formatCount, stackBars } from "@/lib/consumers";
import type { QueryRange } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { PLOT_HEIGHT, Plot, type PlotHover, TimeAxis, formatAxisCount } from "../traffic/charts";

const FALLBACK_W = 960;
const H = PLOT_HEIGHT;

/**
 * Browser sessions over the window, one bar per bucket (a session counts in the bucket of its first
 * event), on the charts' shared plot: a value axis, round times under it, and every bucket read
 * exactly on hover, tap or the arrow keys. Counts are estimates when sessions are sampled.
 */
export function SessionsChart({ points, range }: { points: readonly { ts: string; sessions: number }[]; range: QueryRange }) {
  const tz = useTimeZone();
  const rows = points.map((p) => ({ ts: p.ts, sessions: p.sessions }));
  const keys = ["sessions"] as const;
  const { top } = stackBars(rows, keys, FALLBACK_W, H);
  const hover: PlotHover = {
    count: rows.length,
    title: (i) => formatBucket(rows[i].ts, range, tz),
    rows: (i) => [{ label: "Sessions", value: formatCount(rows[i].sessions), swatch: "tr-fill-ok" }],
  };
  const total = rows.reduce((sum, r) => sum + r.sessions, 0);
  return (
    <figure className="tr-chart">
      <Plot label="Sessions" summary={`${formatCount(total)} sessions over the range, one bar per bucket.`} scale={{ top, format: formatAxisCount }} hover={hover}>
        {(w, active) =>
          stackBars(rows, keys, w, H).bars.map((b) => (
            <g key={b.index} className="tr-bucket">
              <rect className={`tr-hit${active === b.index ? " is-on" : ""}`} x={b.x} y={0} width={b.w} height={H} />
              {b.segments.map((s) => (
                <rect key={s.key} className="tr-fill-ok" x={b.x} y={s.y} width={b.w} height={s.h} rx={b.w >= 6 ? 2 : 0} />
              ))}
            </g>
          ))
        }
      </Plot>
      <TimeAxis rows={rows} range={range} inset />
    </figure>
  );
}
