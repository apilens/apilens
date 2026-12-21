import type { CurvePoint } from "@/lib/identity";
import { stripCells } from "@/lib/incidents";

const clock = (iso: string, tz: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz }).format(new Date(iso));

/**
 * The Incident minute by minute: one cell a minute, darker as more of that minute's requests
 * failed, so when it began, how bad it got and whether it is easing reads in one line. A cell's
 * title gives the minute's numbers.
 */
export function MinuteStrip({ points, tz }: { points: readonly CurvePoint[]; tz: string }) {
  const cells = stripCells(points);
  if (cells.length === 0) return null;
  const peak = Math.max(...cells.map((c) => c.rate));
  return (
    <figure className="inc-strip">
      <div className="inc-strip__cells" role="img" aria-label={`Failure rate a minute from ${clock(cells[0].t, tz)} to ${clock(cells[cells.length - 1].t, tz)}, peaking at ${Math.round(peak * 100)}%`}>
        {cells.map((c) => (
          <span key={c.t} className={`inc-strip__cell inc-strip__cell--${c.level}`} title={`${clock(c.t, tz)} · ${c.failures} of ${c.requests} requests failed`} />
        ))}
      </div>
      <figcaption className="inc-strip__axis">
        <span>{clock(cells[0].t, tz)}</span>
        <span>Failure rate a minute</span>
        <span>{clock(cells[cells.length - 1].t, tz)}</span>
      </figcaption>
    </figure>
  );
}
