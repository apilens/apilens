import Link from "next/link";
import { formatSpan, incidentHref, incidentsHref } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import { formatCount } from "@/lib/consumers";
import { formatPercent } from "@/lib/format";
import type { IncidentAlert, IncidentBreakdowns, IncidentDetail, IncidentEvidence, IncidentImpact, IncidentState, IncidentSummary, NamedApp } from "@/lib/identity";
import { DIMENSION_LABEL, STATE_LABEL, alertObserved, alertSourceHref, alertSourceLabel, anonymousNudge, evidenceLinks, incidentDuration } from "@/lib/incidents";
import { formatLatency } from "@/lib/traffic";
import { formatExact } from "@/lib/passkey-settings";
import { PageHeader } from "../page-header";
import { EmptyState, ErrorState } from "../states";
import "../traffic/traffic.css";
import { ExternalLinks } from "../external-links";
import { BreakdownsSection } from "./breakdowns";
import { IncidentCauseSection } from "./cause";
import { IncidentActivity } from "./activity";
import { EvidenceSection, IncidentChart } from "./evidence";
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

/** The value most behind the failures in each dimension, as a share bar: the Incident's "tags". */
function TopSignals({ breakdowns }: { breakdowns: IncidentBreakdowns | null }) {
  const tops = (breakdowns?.dimensions ?? []).map((d) => ({ dimension: d.dimension, top: (d.values ?? [])[0] })).filter((d): d is { dimension: typeof d.dimension; top: NonNullable<typeof d.top> } => Boolean(d.top));
  if (!breakdowns?.computed || tops.length === 0) return <p className="inc-note">The breakdown appears a few minutes after the incident opens.</p>;
  return (
    <ul className="inc-signals" aria-label="What the failures have in common">
      {tops.map(({ dimension, top }) => (
        <li key={dimension}>
          <span className="inc-signals__dim">{DIMENSION_LABEL[dimension]}</span>
          <span className="inc-signals__bar" aria-hidden="true">
            <span style={{ width: `${Math.max(2, Math.round(top.failure_share * 100))}%` }} />
          </span>
          <span className="inc-signals__pct">{pct(top.failure_share)}</span>
          <span className="inc-signals__val" title={top.label}>
            {top.label}
          </span>
        </li>
      ))}
      <li className="inc-signals__more">
        <a className="inc-link" href="#breakdowns">
          See all breakdowns
        </a>
      </li>
    </ul>
  );
}

type AlertGroup = { key: string; alert: IncidentAlert; count: number; firing: number; endpoints: string[] };

/** Alerts of the same source in one row, with how many fired and how many still fire. */
function groupAlerts(alerts: readonly IncidentAlert[]): AlertGroup[] {
  const groups = new Map<string, AlertGroup>();
  for (const a of alerts) {
    const key = `${a.source.kind}:${a.source.id ?? a.source.name}`;
    const g = groups.get(key) ?? { key, alert: a, count: 0, firing: 0, endpoints: [] };
    g.count++;
    if (a.state === "triggered") g.firing++;
    if (a.scope.endpoint && !g.endpoints.includes(a.scope.endpoint)) g.endpoints.push(a.scope.endpoint);
    if (Date.parse(a.started_at) < Date.parse(g.alert.started_at)) g.alert = a;
    groups.set(key, g);
  }
  return [...groups.values()];
}

function AlertsBlock({ project, alerts, now, tz }: { project: string; alerts: IncidentAlert[]; now: number; tz: string }) {
  return (
    <section className="inc-side__block" aria-labelledby="inc-alerts-h">
      <h2 id="inc-alerts-h">Alerts</h2>
      <table className="inc-alerts" aria-label="Alerts">
        <tbody>
          {groupAlerts(alerts).map(({ key, alert: a, count, firing, endpoints }) => (
            <tr key={key}>
              <td>
                {sourceHref(project, a) ? (
                  <Link className="inc-link" href={sourceHref(project, a)!}>
                    {a.source.name}
                  </Link>
                ) : (
                  <span title={a.source.kind === "rule" ? "This rule was deleted" : undefined}>{a.source.name}</span>
                )}
                {count > 1 ? <span className="inc-count"> ×{count}</span> : null}
                <span className="inc-actor inc-alerts__sub">
                  {alertSourceLabel(a.source.kind)}
                  {endpoints.length > 0 ? ` · ${endpoints.join(", ")}` : ""}
                  {alertObserved(a) ? ` · ${alertObserved(a)}` : ""}
                </span>
              </td>
              <td className="inc-alerts__state">
                <span className={firing > 0 ? "inc-sev inc-sev--high" : "inc-sev"}>{firing > 0 ? (count > 1 ? `${firing} firing` : "Firing") : "Resolved"}</span>
                <span className="inc-actor inc-alerts__sub" title={formatExact(a.started_at, tz)}>
                  {formatAgo(a.started_at, now)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * `/project/<project>/incidents/<ref>`: one Incident, laid out the way an issue page is. The header
 * says what broke, where and for how long, with its totals; the action bar sits under it. The main
 * column opens with the chart and what the failures have in common, then the Evidence (the failing
 * requests with their payloads and traces), Impact and Breakdowns. The side column holds the facts,
 * the Cause, the Alerts, links and the Activity.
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
  /** The project's apps, to link the Evidence to the app's page and name apps in the request drawer. */
  apps?: NamedApp[];
  /** The project's members for the assignee picker; null when the viewer cannot respond or they could not be loaded. */
  assignees?: { user_id: string; name: string }[] | null;
  now: number;
  tz: string;
}) {
  const lasted = formatSpan(incidentDuration(incident, now));
  const curve = (evidence?.curve.windows ?? []).find((w) => w.around === "incident");
  const failures = curve ? (curve.points ?? []).reduce((n, p) => n + p.failures, 0) : null;
  const scope = [appNames(incident), incident.environment].filter(Boolean).join(" · ");
  return (
    <div className="page inc inc-detail">
      <header className="inc-head">
        <div className="inc-head__main">
          <p className="inc-head__ref">
            <span className="inc-ref">{incident.reference}</span>
            <StateTag state={incident.state} />
            <span className={`inc-sev inc-sev--${incident.severity}`}>{capitalised(incident.severity)}</span>
            {incident.muted ? <span className="inc-sev">Muted</span> : null}
          </p>
          <h1 className="inc-head__title">{incident.title}</h1>
          <p className="inc-head__scope">
            {scope}
            {scope ? " · " : ""}
            <span title={formatExact(incident.started_at, tz)}>started {formatAgo(incident.started_at, now)}</span> ·{" "}
            {incident.resolved_at ? <span title={formatExact(incident.resolved_at, tz)}>resolved after {lasted}</span> : <>open for {lasted}</>}
          </p>
        </div>
        <dl className="inc-head__totals">
          <div>
            <dt>Failures</dt>
            <dd>{failures === null ? "–" : formatCount(failures)}</dd>
          </div>
          <div>
            <dt>Consumers</dt>
            <dd>{impact ? formatCount((impact.consumers ?? []).length) : "–"}</dd>
          </div>
          <div>
            <dt>Endpoints</dt>
            <dd>{impact ? formatCount((impact.endpoints ?? []).length) : "–"}</dd>
          </div>
        </dl>
      </header>

      <IncidentRespond project={project} incidentRef={incident.ref} state={incident.state} title={incident.title} severity={incident.severity} assignee={incident.assignee} assignees={assignees} />

      <div className="inc-layout">
        <div className="inc-main">
          <section className="inc-overview" aria-label="Overview">
            <IncidentChart evidence={evidence} tz={tz} />
            <TopSignals breakdowns={breakdowns} />
          </section>

          <nav className="inc-jump inc-jump--page" aria-label="Sections">
            <span>Jump to</span>
            <a href="#evidence">Evidence</a>
            <a href="#impact">Impact</a>
            <a href="#breakdowns">Breakdowns</a>
          </nav>

          <EvidenceSection project={project} evidence={evidence} links={evidenceLinks(project, incident, evidence ?? { samples: [] }, apps, now)} apps={apps} environment={incident.environment} now={now} tz={tz} />

          <section id="impact" className="inc-section">
            <ImpactSection impact={impact} tz={tz} />
          </section>

          <section id="breakdowns" className="inc-section">
            <BreakdownsSection project={project} breakdowns={breakdowns} />
          </section>
        </div>

        <aside className="inc-side" aria-label="Incident details">
          <section className="inc-side__block" aria-label="Details">
            <dl className="inc-side__facts">
              <div>
                <dt>Started</dt>
                <dd>{formatExact(incident.started_at, tz)}</dd>
              </div>
              {incident.resolved_at ? (
                <div>
                  <dt>Resolved</dt>
                  <dd>{formatExact(incident.resolved_at, tz)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Environment</dt>
                <dd>{incident.environment}</dd>
              </div>
              <div>
                <dt>Apps</dt>
                <dd>{appNames(incident) || "None"}</dd>
              </div>
              {incident.reopen_count > 0 ? (
                <div>
                  <dt>Reopened</dt>
                  <dd>{incident.reopen_count === 1 ? "Once" : `${incident.reopen_count} times`}</dd>
                </div>
              ) : null}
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
          </section>

          <div className="inc-side__block">
            <IncidentCauseSection project={project} incidentRef={incident.ref} cause={incident.cause} related={incident.related_issues} />
          </div>

          <AlertsBlock project={project} alerts={incident.alerts ?? []} now={now} tz={tz} />

          <div className="inc-side__block">
            <ExternalLinks project={project} target={{ kind: "incident", ref: incident.ref }} links={incident.links} />
          </div>

          <IncidentActivity project={project} incidentRef={incident.ref} timeline={incident.timeline ?? []} tz={tz} />
        </aside>
      </div>
    </div>
  );
}
