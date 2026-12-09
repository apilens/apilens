import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { RumReplay, RumReplays } from "@/lib/identity";
import { REPLAY_TYPE_HINT, REPLAY_TYPE_LABEL, formatClock, replayClient, replayHref, replaysHref } from "@/lib/replays";
import { RUM_RANGES, RUM_RANGE_LABEL, type RumQuery } from "@/lib/rum";
import { CallTime } from "../ai/when";
import { ErrorState } from "../states";
import { StreamChoice, StreamHead, StreamSegments } from "../stream/stream";
import "./rum.css";

/**
 * `/project/<project>/replays`: the recorded browser sessions (ADR 0020), the latest first. A row
 * is one session: where it started, how long the recording is, and what happened in it (page
 * views, API calls, errors). Environment and range beside the title; state is in the URL.
 */
export function ReplaysView({ project, query: q, replays, environments }: { project: string; query: RumQuery; replays: RumReplays | null; environments: readonly string[] }) {
  return (
    <div className="page st">
      <StreamHead
        title="Session replay"
        count={replays?.replays.length}
        actions={
          <>
            {environments.length > 0 ? <StreamChoice label="Environment" options={[{ key: "", text: "All", href: replaysHref(project, q, { env: "" }), current: q.env === "" }, ...environments.map((e) => ({ key: e, text: e, href: replaysHref(project, q, { env: e }), current: q.env === e }))]} /> : null}
            <StreamSegments label="Range" options={RUM_RANGES.map((r) => ({ key: r, text: r, href: replaysHref(project, q, { range: r }), current: q.range === r }))} />
          </>
        }
      />
      {replays === null ? (
        <div className="st-body">
          <ErrorState text="The recordings couldn’t be loaded just now." href={replaysHref(project, q)} />
        </div>
      ) : replays.replays.length === 0 ? (
        <p className="st-empty">
          No recordings in the last {RUM_RANGE_LABEL[q.range]}. Recording is off until the browser app turns it on: pass <code>replay()</code> from <code>apilens-browser-sdk/replay</code> to <code>init</code> with a sample rate above 0.
        </p>
      ) : (
        <div className="st-wrap">
          <table className="st-table rm-table">
            <caption className="rm-caption">Browser sessions recorded in the last {RUM_RANGE_LABEL[q.range]}, the latest first. Text and inputs are masked in the browser unless the app turned masking off.</caption>
            <thead>
              <tr>
                <th scope="col">Started on</th>
                <th scope="col">Recorded</th>
                <th scope="col" className="st-num">
                  Length
                </th>
                <th scope="col" className="st-num">
                  Page views
                </th>
                <th scope="col" className="st-num">
                  API calls
                </th>
                <th scope="col" className="st-num">
                  Errors
                </th>
                <th scope="col">Browser</th>
              </tr>
            </thead>
            <tbody>
              {replays.replays.map((r) => (
                <ReplayRow key={r.session_id} project={project} replay={r} />
              ))}
            </tbody>
          </table>
          {replays.more ? <p className="rm-more">More recordings match than are listed. Narrow the environment or the time range to reach them.</p> : null}
        </div>
      )}
    </div>
  );
}

function ReplayRow({ project, replay: r }: { project: string; replay: RumReplay }) {
  const client = replayClient(r);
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
      <td className="st-num">{formatClock(r.duration_ms)}</td>
      <td className="st-num">{formatCount(r.views)}</td>
      <td className="st-num">
        {formatCount(r.calls)}
        {r.failed_calls > 0 ? <span className="inl-sub rm-errors">{formatCount(r.failed_calls)} failed</span> : null}
      </td>
      <td className="st-num">{r.errors > 0 ? <span className="rm-errors">{formatCount(r.errors)}</span> : <span className="st-quiet">0</span>}</td>
      <td>{client || <span className="st-quiet">–</span>}</td>
    </tr>
  );
}
