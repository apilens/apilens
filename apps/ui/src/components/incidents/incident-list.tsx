import Link from "next/link";
import { formatSpan, incidentHref, incidentsHref } from "@/lib/alerts";
import { formatCount } from "@/lib/consumers";
import { formatAgo } from "@/lib/first-data";
import type { IncidentState, IncidentSummary } from "@/lib/identity";
import { INCIDENT_VIEW_LABEL as VIEW_LABEL, INCIDENT_VIEW_STATES as VIEW_STATES, type IncidentView, STATE_LABEL, incidentDuration, incidentTimeline, incidentTitle, timelineBar, timelineTick } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { StreamAssignee, StreamChoice, StreamHead } from "../stream/stream";
import { ErrorState } from "../states";

export { incidentView } from "@/lib/incidents";

const EMPTY: Record<IncidentView, string> = {
  unresolved: "Nothing is broken right now. An incident opens when an alert rule or a detector fires, grouping the alerts that fire together.",
  acknowledged: "No one is working an incident right now.",
  resolved: "No incident has recovered yet. A resolved incident reopens if the same cause comes back within 30 minutes.",
  all: "No incidents yet. One opens when an alert rule or a detector fires.",
};

/** The order the groups read in: what needs someone first. */
const GROUPS: readonly IncidentState[] = ["open", "acknowledged", "resolved"];
const GROUP_LABEL: Record<IncidentState, string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };
const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string) => `${formatCount(n)} ${one}${n === 1 ? "" : "s"}`;

function listHref(project: string, view: IncidentView, env: string) {
  const q = new URLSearchParams();
  if (view !== "unresolved") q.set("view", view);
  if (env) q.set("env", env);
  const s = q.toString();
  return `${incidentsHref(project)}${s ? `?${s}` : ""}`;
}

/**
 * `/project/<project>/incidents`: the project's Incidents on one shared time axis. The view
 * (Unresolved, Acknowledged, Resolved, All) is picked in the section menu and titles the page.
 * Rows are grouped by state, what needs someone first. Each row reads left to right: severity and
 * title, then a bar on the axis from when it began to when it ended (or now, pulsing while open),
 * then how long it lasted, what it hit and who has it. `incidents` is null when the API could not
 * answer; it holds every state, and the view filters it. `ingestDegraded` shows the notice that
 * APILens itself is rejecting records, so Traffic drop and uptime Alerts are held back. `now` is
 * the load time, so relative times render the same on the server and in the browser.
 */
export function IncidentsView({
  project,
  incidents,
  view = "unresolved",
  env = "",
  environments = [],
  ingestDegraded = false,
  now,
  tz,
}: {
  project: string;
  incidents: IncidentSummary[] | null;
  view?: IncidentView;
  env?: string;
  environments?: readonly string[];
  ingestDegraded?: boolean;
  now: number;
  tz: string;
}) {
  const rows = (incidents ?? []).filter((i) => VIEW_STATES[view].includes(i.state));
  const axis = incidentTimeline(
    rows.map((i) => i.started_at),
    now,
  );
  const groups = GROUPS.map((state) => ({ state, rows: rows.filter((i) => i.state === state) })).filter((g) => g.rows.length > 0);
  const envChoice =
    environments.length > 0 ? (
      <StreamChoice label="Environment" options={[{ key: "", text: "All", href: listHref(project, view, ""), current: env === "" }, ...environments.map((e) => ({ key: e, text: e, href: listHref(project, view, e), current: e === env }))]} />
    ) : undefined;
  return (
    <div className="page st">
      <StreamHead title={VIEW_LABEL[view]} count={incidents === null ? undefined : rows.length} actions={envChoice} />
      {ingestDegraded && (
        <div className="st-notice" role="status">
          <strong>APILens ingest degraded.</strong> APILens is rejecting or delaying records for this project, so traffic drop and uptime alerts are held back until it recovers.
        </div>
      )}
      {incidents === null ? (
        <div className="st-body">
          <ErrorState text="We couldn’t load incidents just now." href={incidentsHref(project)} />
        </div>
      ) : rows.length === 0 ? (
        <p className="st-empty">{EMPTY[view]}</p>
      ) : (
        <div className="st-wrap">
          <table className="st-table inl" aria-label="Incidents">
            <thead>
              <tr>
                <th scope="col">Incident</th>
                <th scope="col" className="inl-axis">
                  <span className="st-sr-text">When, over the last {timelineTick(axis.span)}</span>
                  <span className="inl-ticks" aria-hidden="true">
                    {axis.ticks.map((t) => (
                      <span key={t}>{timelineTick(t)}</span>
                    ))}
                  </span>
                </th>
                <th scope="col" className="tbl-num">
                  Duration
                </th>
                <th scope="col">Impact</th>
                <th scope="col">
                  <span className="st-sr-text">Assignee</span>
                </th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.state}>
                {groups.length > 1 || view === "all" ? (
                  <tr className="st-group">
                    <th scope="colgroup" colSpan={5}>
                      <span className={`inl-dot inl-dot--${g.state}`} aria-hidden="true" />
                      {GROUP_LABEL[g.state]}
                      <span className="st-group__count">{g.rows.length}</span>
                    </th>
                  </tr>
                ) : null}
                {g.rows.map((i) => (
                  <IncidentRow key={i.id} project={project} incident={i} axis={axis} now={now} tz={tz} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </div>
  );
}

function IncidentRow({ project, incident: i, axis, now, tz }: { project: string; incident: IncidentSummary; axis: { from: number; span: number }; now: number; tz: string }) {
  const apps = (i.apps ?? []).map((a) => a.name).join(", ");
  const last = i.last_alert_at ?? i.started_at;
  const bar = timelineBar(i, axis, now);
  const reopened = i.reopen_count ?? 0;
  const span = `${formatExact(i.started_at, tz)} → ${i.resolved_at ? formatExact(i.resolved_at, tz) : "now"}`;
  const impact = [i.impact && i.impact.endpoint_count > 0 ? plural(i.impact.endpoint_count, "endpoint") : null, i.impact && i.impact.affected_consumers > 0 ? plural(i.impact.affected_consumers, "consumer") : null].filter(Boolean);
  return (
    <tr className="inl-row">
      <th scope="row">
        <div className="inl-item">
          <span className={`inl-sev inl-sev--${i.severity}`} title={`${capitalised(i.severity)} severity`}>
            <span className="st-sr-text">{capitalised(i.severity)} severity</span>
          </span>
          <div className="inl-text">
            <Link className="inl-title" href={incidentHref(project, i.ref)}>
              {incidentTitle(i.title)}
            </Link>
            <span className="inl-meta">
              <span className="st-id">{i.reference}</span>
              {apps ? <span>{apps}</span> : null}
              <span>{i.environment}</span>
              {reopened > 0 ? <span className="inl-flag">Reopened{reopened > 1 ? ` ×${reopened}` : ""}</span> : null}
              {i.muted ? <span className="inl-flag inl-flag--muted">Muted</span> : null}
              <span className="st-sr-text">{STATE_LABEL[i.state]}</span>
            </span>
          </div>
        </div>
      </th>
      <td className="inl-axis">
        <div className="inl-track" title={span}>
          <span className={`inl-bar inl-bar--${i.state}${bar.clipped ? " inl-bar--clipped" : ""}`} style={{ left: `${bar.left}%`, width: `${bar.width}%` }} />
        </div>
      </td>
      <td className="tbl-num">
        <span className="inl-dur">{formatSpan(incidentDuration(i, now))}</span>
        <span className="inl-sub" title={formatExact(last, tz)}>
          {i.resolved_at ? `ended ${formatAgo(i.resolved_at, now)}` : `last alert ${formatAgo(last, now)}`}
        </span>
      </td>
      <td className="inl-impact">{impact.length > 0 ? impact.join(" · ") : <span className="st-quiet">–</span>}</td>
      <td className="inl-who">
        <StreamAssignee name={i.assignee?.name} />
      </td>
    </tr>
  );
}
