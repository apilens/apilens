import Link from "next/link";
import { formatSpan, incidentHref, incidentsHref } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import { formatCount } from "@/lib/consumers";
import { formatPercent } from "@/lib/format";
import type { IncidentAlert, IncidentBreakdowns, IncidentDetail, IncidentEvidence, IncidentImpact, IncidentState, IncidentSummary, NamedApp } from "@/lib/identity";
import { STATE_LABEL, actorText, alertObserved, alertSourceHref, alertSourceLabel, anonymousNudge, evidenceLinks, incidentDuration, timelineText } from "@/lib/incidents";
import { formatLatency } from "@/lib/traffic";
import { formatExact } from "@/lib/passkey-settings";
import { PageHeader } from "../page-header";
import { EmptyState, ErrorState } from "../states";
import "../traffic/traffic.css";
import { ExternalLinks } from "../external-links";
import { BreakdownsSection } from "./breakdowns";
import { IncidentCauseSection } from "./cause";
import { EvidenceSection } from "./evidence";
import { IncidentRespond } from "./respond";
import "./incidents.css";

/** The state as a small tag: Open, Acknowledged or Resolved. */
function StateTag({ state }: { state: IncidentState }) {
  return <span className={`inc-state inc-state--${state}`}>{STATE_LABEL[state]}</span>;
}

const sourceHref = (project: string, a: IncidentAlert) => alertSourceHref(project, a.source);
const appNames = (i: IncidentSummary) => (i.apps ?? []).map((a) => a.name).join(", ");
const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * `/project/<project>/incidents`: the project's Incidents, unresolved first and then newest, each
 * with its state, Severity, scope, when it started and how long it lasted or has lasted so far.
 * `incidents` is null when the API could not answer. `ingestDegraded` shows the "APILens ingest
 * degraded" notice: APILens itself is rejecting records, so Traffic drop and uptime Alerts are held
 * back. `now` is the load time, so relative times render the same on the server and in the browser.
 */
export function IncidentsView({ project, incidents, ingestDegraded = false, now, tz }: { project: string; incidents: IncidentSummary[] | null; ingestDegraded?: boolean; now: number; tz: string }) {
  return (
    <div className="page inc">
      <PageHeader title="Incidents" lead="What went wrong, and for how long: each Incident groups the alerts that tripped together." />
      {ingestDegraded && (
        <div className="inc-notice" role="status">
          <strong>APILens ingest degraded.</strong> APILens is rejecting or delaying records for this project, so traffic drop and uptime alerts are held back until it recovers.
        </div>
      )}
      {incidents === null ? (
        <ErrorState text="We couldn’t load incidents just now." href={incidentsHref(project)} />
      ) : incidents.length === 0 ? (
        <EmptyState>No incidents yet. One opens when an alert rule breaches its threshold.</EmptyState>
      ) : (
        <div className="tr-tablewrap">
          <table className="tr-table" aria-label="Incidents">
            <thead>
              <tr>
                <th scope="col">Incident</th>
                <th scope="col">State</th>
                <th scope="col">Severity</th>
                <th scope="col">Scope</th>
                <th scope="col">Started</th>
                <th scope="col" className="tr-num">
                  Duration
                </th>
              </tr>
            </thead>
            <tbody>
              {incidents.map((i) => (
                <tr key={i.id} className="tr-row">
                  <td data-label="Incident">
                    <span className="inc-title">
                      <span className="inc-ref">{i.reference}</span>
                      <Link href={incidentHref(project, i.ref)}>{i.title}</Link>
                      {i.muted ? <span className="inc-muted">Muted</span> : null}
                    </span>
                  </td>
                  <td data-label="State">
                    <StateTag state={i.state} />
                  </td>
                  <td data-label="Severity">{capitalised(i.severity)}</td>
                  <td data-label="Scope">{[appNames(i), i.environment].filter(Boolean).join(" · ")}</td>
                  <td data-label="Started" title={formatExact(i.started_at, tz)}>
                    {formatAgo(i.started_at, now)}
                  </td>
                  <td className="tr-num" data-label="Duration">
                    {formatSpan(incidentDuration(i, now))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const pct = (share: number) => formatPercent(share, { digits: 0 });

/**
 * What the Incident hurt: its Affected consumers, the Anonymous traffic bucket (with a nudge to
 * report Consumers from the SDK when most failures carry none), the endpoints affected and the peak
 * failing share. Read from the raw requests of the Incident's window.
 */
function ImpactSection({ impact, tz }: { impact: IncidentImpact | null; tz: string }) {
  if (impact === null) {
    return (
      <>
        <h2>Impact</h2>
        <p className="inc-note">We couldn’t load the impact just now.</p>
      </>
    );
  }
  const consumers = impact.consumers ?? [];
  const endpoints = impact.endpoints ?? [];
  const nudge = anonymousNudge(impact.anonymous);
  if (consumers.length === 0 && endpoints.length === 0 && impact.anonymous.failures === 0) {
    return (
      <>
        <h2>Impact</h2>
        <p className="inc-note">No failed or degraded responses in this incident’s window.</p>
      </>
    );
  }
  return (
    <>
      <h2>Impact</h2>
      <dl className="inc-meta">
        <div>
          <dt>Affected consumers</dt>
          <dd>{formatCount(consumers.length)}</dd>
        </div>
        <div>
          <dt>Endpoints affected</dt>
          <dd>{formatCount(endpoints.length)}</dd>
        </div>
        <div>
          <dt>Peak failing share</dt>
          <dd>{pct(impact.peak_failing_share)}</dd>
        </div>
      </dl>
      {consumers.length > 0 && (
        <div className="tr-tablewrap">
          <table className="tr-table" aria-label="Affected consumers">
            <thead>
              <tr>
                <th scope="col">Consumer</th>
                <th scope="col" className="tr-num">
                  Requests
                </th>
                <th scope="col" className="tr-num">
                  Failures
                </th>
                <th scope="col">First affected</th>
                <th scope="col">Last affected</th>
              </tr>
            </thead>
            <tbody>
              {consumers.map((c) => (
                <tr key={c.id} className="tr-row">
                  <td data-label="Consumer">{c.name || c.id}</td>
                  <td className="tr-num" data-label="Requests">
                    {formatCount(c.requests)}
                  </td>
                  <td className="tr-num" data-label="Failures">
                    {formatCount(c.failures)}
                  </td>
                  <td data-label="First affected">{formatExact(c.first_at, tz)}</td>
                  <td data-label="Last affected">{formatExact(c.last_at, tz)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {impact.anonymous.requests > 0 && (
        <section className="inc-anon" aria-label="Anonymous traffic">
          <h3>Anonymous traffic</h3>
          <p>
            {formatCount(impact.anonymous.requests)} requests, {formatCount(impact.anonymous.failures)} failures, {pct(impact.anonymous.share)} of the failures
          </p>
          {nudge && <p className="inc-note">{nudge}</p>}
        </section>
      )}
      {endpoints.length > 0 && (
        <div className="tr-tablewrap">
          <table className="tr-table" aria-label="Endpoints affected">
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col" className="tr-num">
                  Failing share
                </th>
                <th scope="col" className="tr-num">
                  p95
                </th>
              </tr>
            </thead>
            <tbody>
              {endpoints.map((e) => (
                <tr key={`${e.method} ${e.path}`} className="tr-row">
                  <td data-label="Endpoint">
                    <span className="inc-ref">{e.method}</span> {e.path}
                  </td>
                  <td className="tr-num" data-label="Failing share">
                    {pct(e.failing_share)}
                  </td>
                  <td className="tr-num" data-label="p95">
                    {formatLatency(e.p95_ms)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/**
 * `/project/<project>/incidents/<ref>`: one Incident with its header, the Alerts that joined it
 * (each linking to its rule while the rule exists) and its Timeline, oldest first.
 */
export function IncidentView({
  project,
  incident,
  impact = null,
  breakdowns = null,
  evidence = null,
  apps = [],
  assignees = null,
  now,
  tz,
}: {
  project: string;
  incident: IncidentDetail;
  /** Who and what the Incident hurt; null when it has not been computed or could not be loaded. */
  impact?: IncidentImpact | null;
  /** What changed, ranked per dimension; null when it could not be loaded. */
  breakdowns?: IncidentBreakdowns | null;
  /** The frozen Evidence (latest version); null when it could not be loaded. */
  evidence?: IncidentEvidence | null;
  /** The project's apps, to link the Evidence to the app's page. */
  apps?: NamedApp[];
  /** The project's members for the assignee picker; null when the viewer cannot respond or they could not be loaded. */
  assignees?: { user_id: string; name: string }[] | null;
  now: number;
  tz: string;
}) {
  const lasted = formatSpan(incidentDuration(incident, now));
  return (
    <div className="page inc">
      <PageHeader title={incident.title} lead={incident.reference} badge={<StateTag state={incident.state} />} />
      <IncidentRespond project={project} incidentRef={incident.ref} state={incident.state} title={incident.title} severity={incident.severity} assignee={incident.assignee} assignees={assignees} />
      <dl className="inc-meta">
        <div>
          <dt>Severity</dt>
          <dd>{capitalised(incident.severity)}</dd>
        </div>
        {incident.muted ? (
          <div>
            <dt>Notifications</dt>
            <dd>Muted</dd>
          </div>
        ) : null}
        <div>
          <dt>Assignee</dt>
          <dd>{incident.assignee?.name ?? "Unassigned"}</dd>
        </div>
        <div>
          <dt>Environment</dt>
          <dd>{incident.environment}</dd>
        </div>
        <div>
          <dt>Apps</dt>
          <dd>{appNames(incident) || "None"}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd title={formatExact(incident.started_at, tz)}>{formatAgo(incident.started_at, now)}</dd>
        </div>
        <div>
          <dt>{incident.resolved_at ? "Resolved" : "Open for"}</dt>
          <dd title={incident.resolved_at ? formatExact(incident.resolved_at, tz) : undefined}>
            {incident.resolved_at ? `${formatAgo(incident.resolved_at, now)}, after ${lasted}` : lasted}
          </dd>
        </div>
        {incident.recurrence_of && (
          <div>
            <dt>Recurrence of</dt>
            <dd>
              <Link className="inc-link" href={incidentHref(project, incident.recurrence_of.ref)}>
                {incident.recurrence_of.reference}
              </Link>
            </dd>
          </div>
        )}
        {(incident.recurrences ?? []).length > 0 && (
          <div>
            <dt>Recurred as</dt>
            <dd>
              {(incident.recurrences ?? []).map((r, i) => (
                <span key={r.id}>
                  {i > 0 && ", "}
                  <Link className="inc-link" href={incidentHref(project, r.ref)}>
                    {r.reference}
                  </Link>
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>

      <IncidentCauseSection project={project} incidentRef={incident.ref} cause={incident.cause} related={incident.related_issues} />

      <ImpactSection impact={impact} tz={tz} />

      <BreakdownsSection project={project} breakdowns={breakdowns} />

      <EvidenceSection evidence={evidence} links={evidenceLinks(project, incident, evidence ?? { samples: [] }, apps, now)} now={now} tz={tz} />

      <h2>Alerts</h2>
      <div className="tr-tablewrap">
        <table className="tr-table" aria-label="Alerts">
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">State</th>
              <th scope="col">Started</th>
              <th scope="col">Ended</th>
            </tr>
          </thead>
          <tbody>
            {(incident.alerts ?? []).map((a) => (
              <tr key={a.id} className="tr-row">
                <td data-label="Source">
                  {sourceHref(project, a) ? (
                    <Link className="inc-link" href={sourceHref(project, a)!}>
                      {a.source.name}
                    </Link>
                  ) : (
                    <span title={a.source.kind === "rule" ? "This rule was deleted" : undefined}>{a.source.name}</span>
                  )}
                  <span className="inc-actor"> {alertSourceLabel(a.source.kind)}</span>
                </td>
                <td data-label="State">
                  {a.state === "triggered" ? "Triggered" : "Resolved"}
                  {alertObserved(a) && <span className="inc-actor"> {alertObserved(a)}</span>}
                </td>
                <td data-label="Started" title={formatExact(a.started_at, tz)}>
                  {formatAgo(a.started_at, now)}
                </td>
                <td data-label="Ended" title={a.ended_at ? formatExact(a.ended_at, tz) : undefined}>
                  {a.ended_at ? formatAgo(a.ended_at, now) : "Still firing"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ExternalLinks project={project} target={{ kind: "incident", ref: incident.ref }} links={incident.links} />

      <h2>Timeline</h2>
      <ol className="inc-timeline" aria-label="Timeline">
        {(incident.timeline ?? []).map((e) => (
          <li key={e.id}>
            <time dateTime={e.at}>{formatExact(e.at, tz)}</time>
            <span>{timelineText(e)}</span>
            <span className="inc-actor">{actorText(e)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
