import Link from "next/link";
import { formatSpan, incidentHref, incidentsHref } from "@/lib/alerts";
import { formatCount } from "@/lib/consumers";
import { formatAgo } from "@/lib/first-data";
import type { IncidentState, IncidentSummary } from "@/lib/identity";
import { STATE_LABEL, incidentDuration } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { StreamAssignee, StreamChoice, StreamHead, StreamTabs } from "../stream/stream";
import { ErrorState } from "../states";

/** The list's views: unresolved (open and acknowledged) first, as the default. */
export const INCIDENT_VIEWS = ["unresolved", "acknowledged", "resolved", "all"] as const;
export type IncidentView = (typeof INCIDENT_VIEWS)[number];
const VIEW_LABEL: Record<IncidentView, string> = { unresolved: "Unresolved", acknowledged: "Acknowledged", resolved: "Resolved", all: "All" };
const VIEW_STATES: Record<IncidentView, readonly IncidentState[]> = { unresolved: ["open", "acknowledged"], acknowledged: ["acknowledged"], resolved: ["resolved"], all: ["open", "acknowledged", "resolved"] };

/** The view in a `?view=` value; anything else is the default. */
export const incidentView = (v: unknown): IncidentView => (INCIDENT_VIEWS.includes(v as IncidentView) ? (v as IncidentView) : "unresolved");

const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const STATE_CHIP: Record<IncidentState, string> = { open: "st-chip--error", acknowledged: "st-chip--accent", resolved: "st-chip--ok" };
const SEVERITY_CHIP: Record<string, string> = { critical: "st-chip--error", high: "st-chip--warn", medium: "st-chip--accent", low: "" };

function listHref(project: string, view: IncidentView, env: string) {
  const q = new URLSearchParams();
  if (view !== "unresolved") q.set("view", view);
  if (env) q.set("env", env);
  const s = q.toString();
  return `${incidentsHref(project)}${s ? `?${s}` : ""}`;
}

/**
 * `/project/<project>/incidents`: the project's Incidents as a stream. View tabs (Unresolved,
 * Acknowledged, Resolved, All) with counts, an environment choice, then one row per Incident: its
 * severity stripe, title and scope, state, when an Alert last fired in it, how old it is, how long
 * it lasted, who it hurt, its Severity and assignee. `incidents` is null when the API could not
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
  const all = incidents ?? [];
  const inView = (v: IncidentView) => all.filter((i) => VIEW_STATES[v].includes(i.state));
  const rows = inView(view);
  return (
    <div className="page st">
      <StreamHead
        title="Incidents"
        lead="What broke and for how long: each incident groups the alerts that fired together."
        tabs={<StreamTabs label="Views" tabs={INCIDENT_VIEWS.map((v) => ({ key: v, text: VIEW_LABEL[v], href: listHref(project, v, env), current: v === view, count: incidents === null ? undefined : inView(v).length }))} />}
      />
      <div className="st-bar">
        <StreamChoice label="Environment" options={[{ key: "", text: "All", href: listHref(project, view, ""), current: env === "" }, ...environments.map((e) => ({ key: e, text: e, href: listHref(project, view, e), current: e === env }))]} />
        <span className="st-bar__spacer" />
        <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={`${incidentsHref(project)}/rules`}>
          Alert rules
        </Link>
      </div>
      <div className="st-body">
        {ingestDegraded && (
          <div className="st-notice" role="status">
            <strong>APILens ingest degraded.</strong> APILens is rejecting or delaying records for this project, so traffic drop and uptime alerts are held back until it recovers.
          </div>
        )}
        {incidents === null ? (
          <ErrorState text="We couldn’t load incidents just now." href={incidentsHref(project)} />
        ) : (
          <div className="st-wrap">
            <table className="st-table" aria-label="Incidents">
              <thead>
                <tr>
                  <th scope="col">Incident</th>
                  <th scope="col">Last alert</th>
                  <th scope="col">Age</th>
                  <th scope="col" className="st-num">
                    Duration
                  </th>
                  <th scope="col" className="st-num">
                    Consumers
                  </th>
                  <th scope="col" className="st-num">
                    Endpoints
                  </th>
                  <th scope="col">Severity</th>
                  <th scope="col">Assignee</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="st-empty">
                      {view === "unresolved" ? "Nothing is broken right now. An incident opens when an alert rule or a detector fires." : `No ${VIEW_LABEL[view].toLowerCase()} incidents.`}
                    </td>
                  </tr>
                ) : (
                  rows.map((i) => <IncidentRow key={i.id} project={project} incident={i} now={now} tz={tz} />)
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function IncidentRow({ project, incident: i, now, tz }: { project: string; incident: IncidentSummary; now: number; tz: string }) {
  const apps = (i.apps ?? []).map((a) => a.name).join(", ");
  const last = i.last_alert_at ?? i.started_at;
  return (
    <tr>
      <th scope="row">
        <div className={`st-item st-item--${i.severity}`}>
          <span className="st-item__title">
            <Link href={incidentHref(project, i.ref)}>{i.title}</Link>
          </span>
          <span className="st-item__meta">
            <span className="st-id">{i.reference}</span>
            <span className={`st-chip ${STATE_CHIP[i.state]}`}>{STATE_LABEL[i.state]}</span>
            {(i.reopen_count ?? 0) > 0 ? <span className="st-chip st-chip--warn">Reopened{(i.reopen_count ?? 0) > 1 ? ` ×${i.reopen_count}` : ""}</span> : null}
            {i.muted ? <span className="st-chip">Muted</span> : null}
            {apps ? <span>{apps}</span> : null}
            <span>{i.environment}</span>
          </span>
        </div>
      </th>
      <td className="st-when" title={formatExact(last, tz)}>
        {formatAgo(last, now)}
      </td>
      <td className="st-when" title={formatExact(i.started_at, tz)}>
        {formatAgo(i.started_at, now).replace(/ ago$/, "")}
      </td>
      <td className="st-num">{formatSpan(incidentDuration(i, now))}</td>
      <td className="st-num">{i.impact ? formatCount(i.impact.affected_consumers) : "–"}</td>
      <td className="st-num">{i.impact ? formatCount(i.impact.endpoint_count) : "–"}</td>
      <td>
        <span className={`st-chip ${SEVERITY_CHIP[i.severity] ?? ""}`}>{capitalised(i.severity)}</span>
      </td>
      <td>
        <StreamAssignee name={i.assignee?.name} />
      </td>
    </tr>
  );
}
