import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { LogTimeline } from "@/lib/identity";
import { type LogsQuery, histogramBars } from "@/lib/logs";
import { HistogramPlot } from "./histogram-plot";
import { LogTime } from "./log-time";

/**
 * The logs of the window per time bucket, stacked by level (errors at the bottom, where the eye
 * starts), above the list. A bar zooms the list to its bucket, a drag across bars to all of them.
 * Under it, how many logs matched out of how many the range holds, so a narrow search is never
 * mistaken for a quiet app.
 */
export function LogHistogram({ project, query: q, timeline, total, alertHref }: { project: string; query: LogsQuery; timeline: LogTimeline; total: number | null; alertHref: string | null }) {
  const bars = histogramBars(timeline);
  const matched = bars.reduce((n, b) => n + b.total, 0);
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
      <HistogramPlot project={project} query={q} bars={bars} />
      {first && last ? (
        <div className="lg-hist__axis">
          <LogTime at={first.from} minutes />
          <LogTime at={last.to} minutes />
        </div>
      ) : null}
    </figure>
  );
}
