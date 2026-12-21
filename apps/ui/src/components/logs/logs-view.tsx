import Link from "next/link";
import type { LogList, LogPatterns, LogRow, LogTimeline, NamedApp, SavedView } from "@/lib/identity";
import { LEVEL_LABEL, LOG_LEVELS, LOG_RANGES, LOG_RANGE_LABEL, LOG_SEARCH_MAX, type LogsQuery, filterWords, levelKey, liveBlocked, logEndpoint, logsHref, logsSearched, logsUrlParams, logsExportHref, matchPieces, newestRate, optInSnippets, viewQuery, withoutFilter } from "@/lib/logs";
import { projectHref } from "@/lib/routes";
import { ErrorState } from "../states";
import { StreamChoice, StreamHead, StreamSegments, StreamTabs } from "../stream/stream";
import { LiveConsole } from "./live-console";
import { LiveToggle } from "./live-toggle";
import { LogDrawer } from "./log-drawer";
import { LogFieldsPanel, type SidebarField } from "./log-fields";
import { LogHistogram } from "./log-histogram";
import { LogPatternsTable, type PatternsBefore } from "./log-patterns";
import { LogTime } from "./log-time";
import { ViewsMenu } from "./views-menu";
import { WaitForLogs } from "./wait-for-logs";
import "./logs.css";

/**
 * `/project/<project>/logs` (ADR 0025): the application logs, newest first. A row is one log: when,
 * its level, its message (and the template it was written from), the logger, and the request it
 * was written in. Environment and range beside the title; under them, a text search and the
 * lowest level to list. Pages go older with the cursor. State is in the URL.
 */
export function LogsView({
  project,
  query: q,
  logs,
  pinned,
  timeline,
  total,
  fields,
  attrKeys,
  shownAttrs,
  alertHref,
  views,
  userId,
  patterns,
  patternsBefore = null,
  environments,
  apps,
}: {
  project: string;
  query: LogsQuery;
  logs: LogList | null;
  pinned: readonly LogRow[];
  timeline: LogTimeline | null;
  /** Logs of the window before the search and conditions; null when nothing narrows it. */
  total: number | null;
  fields: SidebarField[];
  /** The attribute keys seen lately, for the sidebar's field picker, and those it shows. */
  attrKeys: readonly { field: string; type: string; seen: number }[];
  shownAttrs: readonly string[];
  /** The saved views of the page; null when they could not be read. */
  views: readonly SavedView[] | null;
  userId: string;
  /** Where a new alert rule on error logs starts; null when alert rules are not released. */
  alertHref: string | null;
  /** The Patterns tab's groups; undefined on the Logs tab, null when they could not be read. */
  patterns?: LogPatterns | null;
  /** The pattern counts of the window just before, to show what changed; null when there is none. */
  patternsBefore?: PatternsBefore | null;
  environments: readonly string[];
  apps: readonly NamedApp[];
}) {
  const pinnedIds = new Set(pinned.map((p) => p.id));
  const rows = (logs?.logs ?? []).filter((l) => !pinnedIds.has(l.id));
  // The app column only when there is more than one app to tell apart.
  const appNames = apps.length > 1 ? new Map(apps.map((a) => [a.id.toLowerCase(), a.name])) : null;
  const searched = logsSearched(q);
  // Nothing (more) to list: the note says why. Pinned logs stay on top of it in the table.
  const empty =
    rows.length > 0 ? null : searched ? (
      <p className="st-empty">
        No log in the last {LOG_RANGE_LABEL[q.range]} matches. The search looks in the message, the template and attribute values.{" "}
        <Link href={logsHref(project, q, { q: "", level: "", filters: [] })}>Clear the search</Link>
      </p>
    ) : q.cursor ? (
      <p className="st-empty">
        No older logs in the last {LOG_RANGE_LABEL[q.range]}. <Link href={logsHref(project, q)}>Back to the newest</Link>
      </p>
    ) : (
      <p className="st-empty">
        No logs in the last {LOG_RANGE_LABEL[q.range]}. The SDKs send error logs by default. To send warning, info or debug logs too, set the level (<code>warning</code>, <code>info</code> or <code>debug</code>):{" "}
        {optInSnippets.map((s, i) => (
          <span key={s.platform}>
            {i > 0 && "; "}
            {s.platform} <code>{s.option}</code> or <code>{s.env}</code>
          </span>
        ))}
        . OpenTelemetry (OTLP) logs sent to <code>/otlp/v1/logs</code> are listed here as well.
        <br />
        <WaitForLogs />
      </p>
    );
  return (
    <div className="page st">
      <StreamHead
        title="Logs"
        tabs={
          <StreamTabs
            label="Views"
            tabs={[
              { key: "logs", text: "Logs", href: logsHref(project, q, { tab: "logs" }), current: q.tab === "logs" },
              { key: "patterns", text: "Patterns", href: logsHref(project, q, { tab: "patterns", live: false }), current: q.tab === "patterns" },
            ]}
          />
        }
        actions={
          <>
            <ViewsMenu project={project} views={views} query={viewQuery(q)} userId={userId} />
            <LiveToggle on={q.live} onHref={logsHref(project, q, { live: true })} offHref={logsHref(project, q, { live: false })} blocked={liveBlocked(q)} rate={newestRate(timeline)} />
            {environments.length > 0 ? <StreamChoice label="Environment" options={[{ key: "", text: "All", href: logsHref(project, q, { env: "" }), current: q.env === "" }, ...environments.map((e) => ({ key: e, text: e, href: logsHref(project, q, { env: e }), current: q.env === e }))]} /> : null}
            <StreamSegments label="Range" options={LOG_RANGES.map((r) => ({ key: r, text: r, href: logsHref(project, q, { range: r }), current: q.range === r }))} />
          </>
        }
      />
      <LogSearchForm key={`${q.q}|${q.level}`} project={project} query={q} />
      {q.filters.length > 0 ? <FilterPills project={project} query={q} /> : null}
      <div className="lg-layout">
        <LogFieldsPanel project={project} query={q} fields={fields} attrKeys={attrKeys} shownAttrs={shownAttrs} />
        <div className="lg-main">
      {timeline && !q.cursor && (timeline.buckets ?? []).some((b) => b.total > 0) ? <LogHistogram project={project} query={q} timeline={timeline} total={total} alertHref={alertHref} /> : null}
      {q.tab === "patterns" ? (
        patterns ? (
          <LogPatternsTable project={project} query={q} patterns={patterns} before={patternsBefore} />
        ) : (
          <div className="st-body">
            <ErrorState text="The patterns couldn’t be loaded just now." href={logsHref(project, q)} />
          </div>
        )
      ) : logs === null ? (
        <div className="st-body">
          <ErrorState text="The logs couldn’t be loaded just now." href={logsHref(project, q)} />
        </div>
      ) : empty && pinned.length === 0 ? (
        empty
      ) : q.live && !liveBlocked(q) ? (
        <LiveConsole project={project} query={q} rows={logs.logs ?? []} />
      ) : (
        <div className="st-wrap">
          <table className="st-table lg-table">
            <caption className="lg-caption">
              {q.from || q.to ? (
                <span className="lg-window">
                  <span>
                    Logs {q.from ? <>from <LogTime at={q.from} /> </> : null}
                    {q.to ? <>to <LogTime at={q.to} /></> : null}, newest first.
                  </span>
                  <Link href={logsHref(project, q, { from: "", to: "" })}>Back to the last {LOG_RANGE_LABEL[q.range]}</Link>
                </span>
              ) : q.cursor ? (
                `Older logs of the last ${LOG_RANGE_LABEL[q.range]}, newest first.`
              ) : (
                `Logs of the last ${LOG_RANGE_LABEL[q.range]}, newest first.`
              )}
            </caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Level</th>
                {appNames ? <th scope="col">App</th> : null}
                <th scope="col">Message</th>
                {q.cols.map((c) => (
                  <th key={c} scope="col">
                    {c}
                  </th>
                ))}
                <th scope="col">Logger</th>
                <th scope="col">Request</th>
              </tr>
            </thead>
            {pinned.length > 0 ? (
              <tbody className="lg-pinned">
                <tr className="lg-pinned__head">
                  <th colSpan={5 + q.cols.length + (appNames ? 1 : 0)} scope="colgroup">
                    Pinned ({pinned.length})<Link href={logsHref(project, q, { pins: [] })}>Clear pins</Link>
                  </th>
                </tr>
                {pinned.map((l) => (
                  <LogLine key={l.id} log={l} search={q.q} app={appNames ? (appNames.get(l.app_id.toLowerCase()) ?? "") : null} cols={q.cols} open={l.id === q.log} href={logsHref(project, q, { log: l.id })} />
                ))}
              </tbody>
            ) : null}
            {rows.length > 0 ? (
              <tbody>
                {rows.map((l) => (
                  <LogLine key={l.id} log={l} search={q.q} app={appNames ? (appNames.get(l.app_id.toLowerCase()) ?? "") : null} cols={q.cols} open={l.id === q.log} href={logsHref(project, q, { log: l.id })} />
                ))}
              </tbody>
            ) : null}
          </table>
          {empty ?? (
            <nav className="lg-pages lg-export" aria-label="Export">
              <span>Export the first 10,000 logs of this view:</span>
              <a href={logsExportHref(project, q, "csv")} download>
                CSV
              </a>
              <a href={logsExportHref(project, q, "jsonl")} download>
                JSONL
              </a>
            </nav>
          )}
          {q.cursor || logs.next_cursor ? (
            <nav className="lg-pages" aria-label="Pages">
              {q.cursor ? <Link href={logsHref(project, q)}>Newest</Link> : null}
              {logs.next_cursor ? <Link href={logsHref(project, q, { cursor: logs.next_cursor })}>Older logs</Link> : null}
            </nav>
          ) : null}
        </div>
      )}
        </div>
      </div>
      {q.log ? <LogDrawer key={q.log} project={project} query={q} apps={apps} /> : null}
    </div>
  );
}

/** Finds logs by text and level: a plain GET form, so the search is the URL's `q` and `level`. */
function LogSearchForm({ project, query: q }: { project: string; query: LogsQuery }) {
  const kept = logsUrlParams({ ...q, q: "", level: "", cursor: "" });
  const searched = q.q !== "" || q.level !== "";
  return (
    <form className="lg-find" action={projectHref(project, "logs")} method="get" role="search" aria-label="Search logs">
      {kept.map(([k, v]) => (
        <input key={`${k}=${v}`} type="hidden" name={k} value={v} />
      ))}
      <label className="lg-find__f">
        <span>Search</span>
        <span className="ob-in lg-find__in">
          <input type="search" name="q" defaultValue={q.q} maxLength={LOG_SEARCH_MAX} autoComplete="off" spellCheck={false} placeholder="Text in a message or attribute" />
        </span>
      </label>
      <label className="lg-find__f lg-find__f--level">
        <span>Level</span>
        <select name="level" className="lg-find__select" defaultValue={q.level}>
          <option value="">All</option>
          {LOG_LEVELS.map((l) => (
            <option key={l} value={l}>
              {l} and above
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm">
        Search
      </button>
      {searched ? (
        <Link className="lg-find__clear" href={logsHref(project, q, { q: "", level: "" })}>
          Clear
        </Link>
      ) : null}
    </form>
  );
}

/** The conditions as pills, each with a link that removes it; "Clear all" when there are several. */
function FilterPills({ project, query: q }: { project: string; query: LogsQuery }) {
  return (
    <ul className="lg-pills" aria-label="Filters">
      {q.filters.map((f) => (
        <li key={f} className="lg-pill">
          <span>{filterWords(f)}</span>
          <Link href={logsHref(project, q, { filters: withoutFilter(q.filters, f) })} aria-label={`Remove the filter ${filterWords(f)}`} className="lg-pill__x">
            ×
          </Link>
        </li>
      ))}
      {q.filters.length > 1 ? (
        <li>
          <Link className="lg-find__clear" href={logsHref(project, q, { filters: [] })}>
            Clear all
          </Link>
        </li>
      ) : null}
    </ul>
  );
}

/** `text` with every match of the search marked. */
function Marked({ text, term }: { text: string; term: string }) {
  return (
    <>
      {matchPieces(text, term).map((p, i) =>
        p.match ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: pieces are positional
          <mark key={i} className="lg-mark">
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

function LogLine({ log: l, search, app, cols, open, href }: { log: LogRow; search: string; app: string | null; cols: readonly string[]; open: boolean; href: string }) {
  const level = levelKey(l.level);
  const endpoint = logEndpoint(l);
  const template = l.message_template && l.message_template !== l.message ? l.message_template : "";
  return (
    <tr className={`lg-row--${level}${open ? " lg-row--open" : ""}`}>
      <td className="lg-time">
        <LogTime at={l.timestamp} />
      </td>
      <td>
        <span className={`lg-level lg-level--${level}`}>{LEVEL_LABEL[l.level] ?? l.level.toLowerCase()}</span>
      </td>
      {app === null ? null : <td className="lg-logger">{app || <span className="st-quiet">–</span>}</td>}
      <th scope="row" className="lg-msg">
        <Link className="lg-open" href={href} scroll={false} aria-current={open ? "true" : undefined}>
          <span className="lg-msg__text" title={l.message}>
            {l.message ? <Marked text={l.message} term={search} /> : <span className="st-quiet">(empty message)</span>}
          </span>
        </Link>
        {template ? (
          <span className="lg-sub" title={template}>
            {template}
          </span>
        ) : null}
      </th>
      {cols.map((c) => (
        <td key={c} className="lg-attr" title={l.attributes?.[c]}>
          {l.attributes?.[c] ?? <span className="st-quiet">–</span>}
        </td>
      ))}
      <td className="lg-logger">{l.logger_name || <span className="st-quiet">–</span>}</td>
      <td className="lg-req">{endpoint || <span className="st-quiet">–</span>}</td>
    </tr>
  );
}
