import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { LogPatterns } from "@/lib/identity";
import { LEVEL_LABEL, type LogsQuery, type PatternChange, hidePatternHref, levelKey, logsHref, patternChange, patternHref } from "@/lib/logs";
import { LogTime } from "./log-time";
import "../rum/rum.css";

/** The pattern counts of the window just before the shown one; `complete` when it lists them all. */
export type PatternsBefore = { counts: ReadonlyMap<string, number>; complete: boolean };

/** A pattern's change against the window before, in a few words. */
function Change({ change }: { change: PatternChange | null }) {
  if (change === null) return <span className="st-quiet">–</span>;
  if (change.kind === "new") return <span className="lg-change lg-change--new">New</span>;
  if (change.kind === "same") return <span className="lg-change">As before</span>;
  const times = change.times >= 10 ? "10×+" : `${change.times}×`;
  return <span className={`lg-change lg-change--${change.kind}`}>{change.kind === "more" ? `${times} more` : `${times} fewer`}</span>;
}

/**
 * The Patterns tab: the filtered logs grouped by what wrote them, most first. A row is a pattern,
 * its newest log as a sample, how many logs it has and their share, how it compares with the
 * window just before (new, several times more or fewer), how many are warnings and errors, and
 * when it was last seen. A pattern opens its logs; Hide leaves it out with a condition; the sample
 * opens in the drawer, where its logs can also be dropped at ingest.
 */
export function LogPatternsTable({ project, query: q, patterns, before = null }: { project: string; query: LogsQuery; patterns: LogPatterns; before?: PatternsBefore | null }) {
  const rows = patterns.patterns ?? [];
  if (rows.length === 0) return <p className="st-empty">No logs to group in this window.</p>;
  const total = Math.max(1, patterns.total);
  return (
    <div className="st-wrap">
      <table className="st-table lg-table lg-patterns">
        <caption className="lg-caption">
          {formatCount(patterns.total)} logs in {rows.length === 1 ? "one pattern" : `${formatCount(rows.length)} patterns`}
          {rows.length >= 50 ? " (the 50 largest)" : ""}. A pattern is the template a log was written from, or its message with ids and numbers replaced.
          {before ? " Change compares each with the window just before, as long." : ""}
        </caption>
        <thead>
          <tr>
            <th scope="col">Pattern</th>
            <th scope="col" className="st-num">
              Logs
            </th>
            {before ? <th scope="col">Change</th> : null}
            <th scope="col" className="st-num">
              Warnings
            </th>
            <th scope="col" className="st-num">
              Errors
            </th>
            <th scope="col">Last seen</th>
            <th scope="col">
              <span className="st-sr-text">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.pattern} className={p.errors ? "lg-row--error" : p.warnings ? "lg-row--warning" : undefined}>
              <th scope="row" className="lg-msg">
                <Link className="lg-open" href={patternHref(project, q, p.pattern)} title="List the logs of this pattern">
                  <span className="lg-msg__text">{p.pattern}</span>
                </Link>
                <Link className="lg-sub lg-sample" href={logsHref(project, q, { log: p.sample_id })} scroll={false} title="Open the newest log of this pattern">
                  <span className={`lg-level lg-level--${levelKey(p.sample_level)}`}>{LEVEL_LABEL[p.sample_level] ?? p.sample_level}</span> {p.sample_message}
                </Link>
              </th>
              <td className="st-num">
                <span className="lg-share">
                  <span className="lg-share__bar" style={{ width: `${Math.max(2, (p.count / total) * 100)}%` }} />
                </span>
                {formatCount(p.count)}
              </td>
              {before ? (
                <td>
                  <Change change={patternChange(p.count, before.counts, p.pattern, before.complete)} />
                </td>
              ) : null}
              <td className="st-num">{p.warnings ? formatCount(p.warnings) : <span className="st-quiet">0</span>}</td>
              <td className="st-num">{p.errors ? <span className="rm-errors lg-errn">{formatCount(p.errors)}</span> : <span className="st-quiet">0</span>}</td>
              <td className="lg-time">
                <LogTime at={p.last_seen} />
              </td>
              <td className="is-stream__actions">
                <span className="is-actions">
                  <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={hidePatternHref(project, q, p.pattern)} scroll={false} title="Leave this pattern’s logs out of the view">
                    Hide
                  </Link>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
