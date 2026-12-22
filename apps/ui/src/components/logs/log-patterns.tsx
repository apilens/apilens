import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { LogPatterns } from "@/lib/identity";
import { LEVEL_LABEL, type LogsQuery, levelKey, logsHref, patternHref } from "@/lib/logs";
import { LogTime } from "./log-time";
import "../rum/rum.css";

/**
 * The Patterns tab: the filtered logs grouped by what wrote them, most first. A row is a pattern,
 * its newest log as a sample, how many logs it has and their share, how many are warnings and
 * errors, and when it was last seen. A pattern opens its logs; the sample opens in the drawer.
 */
export function LogPatternsTable({ project, query: q, patterns }: { project: string; query: LogsQuery; patterns: LogPatterns }) {
  const rows = patterns.patterns ?? [];
  if (rows.length === 0) return <p className="st-empty">No logs to group in this window.</p>;
  const total = Math.max(1, patterns.total);
  return (
    <div className="st-wrap">
      <table className="st-table lg-table lg-patterns">
        <caption className="lg-caption">
          {formatCount(patterns.total)} logs in {rows.length === 1 ? "one pattern" : `${formatCount(rows.length)} patterns`}
          {rows.length >= 50 ? " (the 50 largest)" : ""}. A pattern is the template a log was written from, or its message with ids and numbers replaced.
        </caption>
        <thead>
          <tr>
            <th scope="col">Pattern</th>
            <th scope="col" className="tbl-num">
              Logs
            </th>
            <th scope="col" className="tbl-num">
              Warnings
            </th>
            <th scope="col" className="tbl-num">
              Errors
            </th>
            <th scope="col">Last seen</th>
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
              <td className="tbl-num">
                <span className="lg-share">
                  <span className="lg-share__bar" style={{ width: `${Math.max(2, (p.count / total) * 100)}%` }} />
                </span>
                {formatCount(p.count)}
              </td>
              <td className="tbl-num">{p.warnings ? formatCount(p.warnings) : <span className="st-quiet">0</span>}</td>
              <td className="tbl-num">{p.errors ? <span className="rm-errors lg-errn">{formatCount(p.errors)}</span> : <span className="st-quiet">0</span>}</td>
              <td className="lg-time">
                <LogTime at={p.last_seen} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
