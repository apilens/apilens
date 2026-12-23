import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { RumReplay, RumReplays } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { REPLAY_CONSOLE_LEVELS, REPLAY_SEARCH_MAX, REPLAY_SEARCH_MIN, REPLAY_SORT_FIRST, REPLAY_TYPE_HINT, REPLAY_TYPE_LABEL, type ReplaySort, type ReplaysQuery, formatClock, matchLabel, matchStartMs, replayClient, replayHref, replaysHref, replaysParams, replaysSearched } from "@/lib/replays";
import { projectHref } from "@/lib/routes";
import { RUM_RANGES, RUM_RANGE_LABEL } from "@/lib/rum";
import { CallTime } from "../when";
import { Pagination } from "../pagination/pagination";
import { ErrorState } from "../states";
import { StreamChoice, StreamHead, StreamSegments } from "../stream/stream";
import "../traffic/traffic.css";
import "./rum.css";

/**
 * `/project/<project>/replays`: the recorded browser sessions (ADR 0020), a page at a time, the
 * latest first unless a column header (Started on, Length, Errors) picked another order. A row
 * is one session: where it started, how long the recording is, and what happened in it (page
 * views, API calls, errors). Environment and range beside the title; under them, the search inside
 * the recordings (ADR 0024): what was clicked and what the console printed. State is in the URL.
 */
export function ReplaysView({ project, query: q, params, replays, environments }: { project: string; query: ReplaysQuery; params: SearchParams; replays: RumReplays | null; environments: readonly string[] }) {
  const searched = replaysSearched(q);
  return (
    <div className="page st">
      <StreamHead
        title="Session replay"
        count={replays?.total}
        actions={
          <>
            {environments.length > 0 ? <StreamChoice label="Environment" options={[{ key: "", text: "All", href: replaysHref(project, q, { env: "" }), current: q.env === "" }, ...environments.map((e) => ({ key: e, text: e, href: replaysHref(project, q, { env: e }), current: q.env === e }))]} /> : null}
            <StreamSegments label="Range" options={RUM_RANGES.map((r) => ({ key: r, text: r, href: replaysHref(project, q, { range: r }), current: q.range === r }))} />
          </>
        }
      />
      <ReplaySearchForm project={project} query={q} />
      {replays === null ? (
        <div className="st-body">
          <ErrorState text="The recordings couldn’t be loaded just now." href={replaysHref(project, q)} />
        </div>
      ) : replays.replays.length === 0 && searched ? (
        <p className="st-empty">
          No recording in the last {RUM_RANGE_LABEL[q.range]} matches. Only clicks and console lines are searched, text is found only where the app does not mask it, and recordings made before search existed are not found.{" "}
          <Link href={replaysHref(project, q, { click: "", console: "", level: "" })}>Clear the search</Link>
        </p>
      ) : replays.replays.length === 0 ? (
        <p className="st-empty">
          No recordings in the last {RUM_RANGE_LABEL[q.range]}. Recording is off until the browser app turns it on: pass <code>replay()</code> from <code>apilens-browser-sdk/replay</code> to <code>init</code> with a sample rate above 0.
        </p>
      ) : (
        <div className="st-wrap">
          <table className="st-table rm-table">
            <caption className="rm-caption">
              {searched ? `Recordings of the last ${RUM_RANGE_LABEL[q.range]} in which the search matched, ${REPLAY_SORT_FIRST[q.sort]}. A recording opens just before its first match.` : `Browser sessions recorded in the last ${RUM_RANGE_LABEL[q.range]}, ${REPLAY_SORT_FIRST[q.sort]}. Text and inputs are masked in the browser unless the app turned masking off.`}
            </caption>
            <thead>
              <tr>
                <SortHeader project={project} q={q} sort="started" label="Started on" />
                <th scope="col">Recorded</th>
                <SortHeader project={project} q={q} sort="duration" label="Length" num />
                <th scope="col" className="tbl-num">
                  Page views
                </th>
                <th scope="col" className="tbl-num">
                  API calls
                </th>
                <SortHeader project={project} q={q} sort="errors" label="Errors" num />
                <th scope="col">Browser</th>
              </tr>
            </thead>
            <tbody>
              {replays.replays.map((r) => (
                <ReplayRow key={r.session_id} project={project} replay={r} />
              ))}
            </tbody>
          </table>
          <Pagination pathname={projectHref(project, "replays")} params={params} total={replays.total} label="Recordings pages" always className="tr-pg rp-pg" />
        </div>
      )}
    </div>
  );
}

/** A column the list can be ordered by: a link that keeps the filters and starts again at page 1. */
function SortHeader({ project, q, sort, label, num = false }: { project: string; q: ReplaysQuery; sort: ReplaySort; label: string; num?: boolean }) {
  const on = q.sort === sort;
  return (
    <th scope="col" className={num ? "tbl-num" : undefined} aria-sort={on ? "descending" : undefined}>
      <Link className="tr-sort" href={replaysHref(project, q, { sort })} scroll={false} prefetch={false} title={`Sort by ${label.toLowerCase()}, ${REPLAY_SORT_FIRST[sort]}`}>
        {label}
      </Link>
    </th>
  );
}

/**
 * Finds recordings by what happened in them: a plain GET form, so the search is the URL's `click`,
 * `console` and `level`. The range and environment ride along as hidden fields.
 */
function ReplaySearchForm({ project, query: q }: { project: string; query: ReplaysQuery }) {
  const kept = replaysParams({ ...q, click: "", console: "", level: "" });
  return (
    <form className="rp-find" action={projectHref(project, "replays")} method="get" role="search" aria-label="Search inside recordings">
      {kept.map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <label className="rp-find__f">
        <span>Clicked</span>
        <span className="ah-search rp-find__in">
          <input type="search" name="click" defaultValue={q.click} minLength={REPLAY_SEARCH_MIN} maxLength={REPLAY_SEARCH_MAX} autoComplete="off" spellCheck={false} placeholder="button#pay or its text" />
        </span>
      </label>
      <label className="rp-find__f">
        <span>Console</span>
        <span className="ah-search rp-find__in">
          <input type="search" name="console" defaultValue={q.console} minLength={REPLAY_SEARCH_MIN} maxLength={REPLAY_SEARCH_MAX} autoComplete="off" spellCheck={false} placeholder="Text of a console line" />
        </span>
      </label>
      <label className="rp-find__f rp-find__f--level">
        <span>Level</span>
        <select name="level" className="ah-field" defaultValue={q.level}>
          <option value="">Any</option>
          {REPLAY_CONSOLE_LEVELS.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm">
        Search
      </button>
      {replaysSearched(q) ? (
        <Link className="rp-find__clear" href={replaysHref(project, q, { click: "", console: "", level: "" })}>
          Clear
        </Link>
      ) : null}
    </form>
  );
}

function ReplayRow({ project, replay: r }: { project: string; replay: RumReplay }) {
  const client = replayClient(r);
  const m = r.match ? matchLabel(r.match) : null;
  return (
    <tr>
      <th scope="row">
        <Link className="rp-open" href={replayHref(project, r.session_id)} prefetch={false}>
          <code className="rm-view">{r.first_path || r.first_view || "(no page view)"}</code>
        </Link>
        <span className="inl-sub">
          <CallTime at={r.started_at} />
          {r.environment ? ` · ${r.environment}` : ""}
        </span>
        {r.match && m ? (
          <Link className="rp-match" href={replayHref(project, r.session_id, matchStartMs(r.match))} prefetch={false} title="Open the recording just before this">
            <span className="rp-match__at">{formatClock(r.match.offset_ms)}</span>
            <span className={r.match.kind === "console" && (r.match.level === "error" || r.match.level === "warn") ? `rp-match__lead rp-match__lead--${r.match.level}` : "rp-match__lead"}>{m.lead}</span>
            {m.what ? <code>{m.what}</code> : null}
            {m.quote ? <span className="rp-match__q">{m.quote}</span> : null}
          </Link>
        ) : null}
      </th>
      <td>
        <span title={REPLAY_TYPE_HINT[r.replay_type]}>{REPLAY_TYPE_LABEL[r.replay_type]}</span>
        {r.live ? <span className="rp-live">Live</span> : null}
        {r.playable ? null : (
          <span className="inl-sub" title="A segment of this recording did not arrive, so it cannot be played back">
            Incomplete
          </span>
        )}
      </td>
      <td className="tbl-num">{formatClock(r.duration_ms)}</td>
      <td className="tbl-num">{formatCount(r.views)}</td>
      <td className="tbl-num">
        {formatCount(r.calls)}
        {r.failed_calls > 0 ? <span className="inl-sub rm-errors">{formatCount(r.failed_calls)} failed</span> : null}
      </td>
      <td className="tbl-num">{r.errors > 0 ? <span className="rm-errors">{formatCount(r.errors)}</span> : <span className="st-quiet">0</span>}</td>
      <td>{client || <span className="st-quiet">–</span>}</td>
    </tr>
  );
}
