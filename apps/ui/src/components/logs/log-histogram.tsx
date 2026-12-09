import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { LogTimeline } from "@/lib/identity";
import { HISTOGRAM_LEVELS, type LogsQuery, histogramBars, logsHref } from "@/lib/logs";
import { LogTime } from "./log-time";

/**
 * The logs of the window per time bucket, stacked by level (errors at the bottom, where the eye
 * starts), above the list. A bar zooms the list to its bucket. Under it, how many logs matched out
 * of how many the range holds, so a narrow search is never mistaken for a quiet app.
 */
export function LogHistogram({ project, query: q, timeline, total, alertHref }: { project: string; query: LogsQuery; timeline: LogTimeline; total: number | null; alertHref: string | null }) {
  const bars = histogramBars(timeline);
  const matched = bars.reduce((n, b) => n + b.total, 0);
  const peak = Math.max(1, ...bars.map((b) => b.total));
  const first = bars[0];
  const last = bars[bars.length - 1];
  return (
    <figure className="lg-hist">
      <figcaption className="lg-hist__count">
        {total !== null && total !== matched ? (
          <>
            <strong>{formatCount(matched)}</strong> of {formatCount(total)} logs match
          </>
        ) : (
          <>
            <strong>{formatCount(matched)}</strong> {matched === 1 ? "log" : "logs"}
          </>
        )}
        {alertHref ? (
          <Link className="lg-hist__alert" href={alertHref}>
            Alert on error logs
          </Link>
        ) : null}
      </figcaption>
      <div className="lg-hist__plot" role="list" aria-label="Logs per time bucket">
        {bars.map((b) => (
          <Link
            key={b.from}
            role="listitem"
            className="lg-hist__bar"
            href={logsHref(project, q, { from: b.from, to: b.to })}
            scroll={false}
            title={`${b.total} logs${b.total ? `: ${HISTOGRAM_LEVELS.filter((l) => b.counts[l]).map((l) => `${b.counts[l]} ${l}`).join(", ")}` : ""}. Zoom in.`}
            aria-label={`${b.total} logs from ${b.from}`}
          >
            <span className="lg-hist__stack" style={{ height: `${(b.total / peak) * 100}%` }}>
              {HISTOGRAM_LEVELS.map((l) =>
                b.counts[l] ? <span key={l} className={`lg-hist__seg lg-hist__seg--${l}`} style={{ flexGrow: b.counts[l] }} /> : null,
              )}
            </span>
          </Link>
        ))}
      </div>
      {first && last ? (
        <div className="lg-hist__axis">
          <LogTime at={first.from} minutes />
          <LogTime at={last.to} minutes />
        </div>
      ) : null}
    </figure>
  );
}
