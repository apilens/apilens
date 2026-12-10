"use client";

import { formatBucket, formatCount, stackBars } from "@/lib/consumers";
import { TIME_PARTS, type TimePart, callRow, timeParts } from "@/lib/dependencies";
import type { DependencyTimePoint, QueryRange } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { shareText } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { PLOT_HEIGHT, Plot, type PlotHover, TimeAxis, formatAxisCount } from "../traffic/charts";

const FALLBACK_W = 960;
const H = PLOT_HEIGHT;

/**
 * Where the request time went, per bucket: the summed response time of the bucket's requests
 * stacked into app code, database, outbound HTTP and the rest (`parts`, from the baseline up).
 * Exact numbers, from the request and dependency rollups.
 */
export function TimeSplitChart({ points, range, parts }: { points: DependencyTimePoint[]; range: QueryRange; parts: TimePart[] }) {
  const tz = useTimeZone();
  const shown = TIME_PARTS.filter((p) => parts.includes(p.key));
  const keys = shown.map((p) => p.key);
  const className = Object.fromEntries(TIME_PARTS.map((p) => [p.key, p.className])) as Record<TimePart, string>;
  const rows = points.map((p) => ({ ts: p.ts, requests: p.requests, request_ms: p.request_ms, ...timeParts(p) }));
  const { top } = stackBars(rows, keys, FALLBACK_W, H);
  const hover: PlotHover = {
    count: rows.length,
    title: (i) => formatBucket(rows[i].ts, range, tz),
    rows: (i) => {
      const r = rows[i];
      if (r.requests === 0) return [{ label: "Requests", value: "0" }];
      return [
        { label: "Requests", value: formatCount(r.requests) },
        { label: "Response time", value: formatLatency(r.request_ms) },
        ...shown.map((p) => ({ label: p.label, value: `${formatLatency(r[p.key])} (${shareText(r.request_ms > 0 ? r[p.key] / r.request_ms : null)})`, swatch: p.className })),
      ];
    },
  };
  return (
    <figure className="tr-chart">
      <Plot label="Where the time goes" summary="Summed response time per bucket, stacked by where it was spent." scale={{ top, format: formatLatency }} hover={hover}>
        {(w, active) =>
          stackBars(rows, keys, w, H).bars.map((b) => (
            <g key={b.index} className="tr-bucket">
              <rect className={`tr-hit${active === b.index ? " is-on" : ""}`} x={b.x} y={0} width={b.w} height={H} />
              {b.segments.map((s) => (
                <rect key={s.key} className={className[s.key]} x={b.x} y={s.y} width={b.w} height={s.h} rx={b.w >= 6 ? 2 : 0} />
              ))}
            </g>
          ))
        }
      </Plot>
      <TimeAxis rows={rows} range={range} inset />
    </figure>
  );
}

const CALLS = [
  { key: "ok", label: "Succeeded", className: "tr-fill-ok" },
  { key: "failed", label: "Failed", className: "tr-fill-5xx" },
] as const;

/** One dependency over time: its calls per bucket, the failed ones on top, and the time spent in it. */
export function DependencyCallsChart({ points, range }: { points: DependencyTimePoint[]; range: QueryRange }) {
  const tz = useTimeZone();
  const rows = points.map(callRow);
  const callKeys = CALLS.map((c) => c.key);
  const calls = stackBars(rows, callKeys, FALLBACK_W, H);
  const time = stackBars(rows, ["total_ms"] as const, FALLBACK_W, H);
  const title = (i: number) => formatBucket(rows[i].ts, range, tz);
  const callHover: PlotHover = {
    count: rows.length,
    title,
    rows: (i) => {
      const r = rows[i];
      const total = r.ok + r.failed;
      if (total === 0) return [{ label: "Calls", value: "0" }];
      return [{ label: "Calls", value: formatCount(total) }, ...CALLS.map((c) => ({ label: c.label, value: `${formatCount(r[c.key])} (${shareText(r[c.key] / total)})`, swatch: c.className }))];
    },
  };
  const timeHover: PlotHover = {
    count: rows.length,
    title,
    rows: (i) => {
      const r = rows[i];
      const total = r.ok + r.failed;
      if (total === 0) return [{ label: "Calls", value: "0" }];
      return [
        { label: "Time in it", value: formatLatency(r.total_ms), swatch: "tc-fill-db" },
        { label: "Average call", value: formatLatency(r.total_ms / total) },
      ];
    },
  };
  return (
    <div className="tr-charts tc-charts">
      <figure className="tr-chart">
        <ul className="tr-legend" aria-label="Calls legend">
          {CALLS.map((c) => (
            <li key={c.key}>
              <span className={`tr-swatch ${c.className}`} aria-hidden="true" />
              {c.label}
            </li>
          ))}
        </ul>
        <Plot label="Calls" summary="Calls to the dependency per bucket, the failed ones on top." scale={{ top: calls.top, format: formatAxisCount }} hover={callHover}>
          {(w, active) =>
            stackBars(rows, callKeys, w, H).bars.map((b) => (
              <g key={b.index} className="tr-bucket">
                <rect className={`tr-hit${active === b.index ? " is-on" : ""}`} x={b.x} y={0} width={b.w} height={H} />
                {b.segments.map((s) => (
                  <rect key={s.key} className={s.key === "failed" ? "tr-fill-5xx" : "tr-fill-ok"} x={b.x} y={s.y} width={b.w} height={s.h} rx={b.w >= 6 ? 2 : 0} />
                ))}
              </g>
            ))
          }
        </Plot>
        <TimeAxis rows={rows} range={range} inset />
      </figure>
      <figure className="tr-chart">
        <ul className="tr-legend" aria-label="Time legend">
          <li>
            <span className="tr-swatch tc-fill-db" aria-hidden="true" />
            Time in it
          </li>
        </ul>
        <Plot label="Time" summary="Summed duration of the calls per bucket." scale={{ top: time.top, format: formatLatency }} hover={timeHover}>
          {(w, active) =>
            stackBars(rows, ["total_ms"] as const, w, H).bars.map((b) => (
              <g key={b.index} className="tr-bucket">
                <rect className={`tr-hit${active === b.index ? " is-on" : ""}`} x={b.x} y={0} width={b.w} height={H} />
                {b.segments.map((s) => (
                  <rect key={s.key} className="tc-fill-db" x={b.x} y={s.y} width={b.w} height={s.h} rx={b.w >= 6 ? 2 : 0} />
                ))}
              </g>
            ))
          }
        </Plot>
        <TimeAxis rows={rows} range={range} inset />
      </figure>
    </div>
  );
}
