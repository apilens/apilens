import Link from "next/link";
import type { ReactNode } from "react";
import { formatSpan, incidentHref } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import { formatCount } from "@/lib/consumers";
import { formatPercent } from "@/lib/format";
import type { IncidentAlert, IncidentBreakdowns, IncidentDetail, IncidentEvidence, IncidentImpact, IncidentSummary, LinkedIncident, NamedApp } from "@/lib/identity";
import { DIMENSION_LABEL, STATE_LABEL, alertObserved, autoResolveAt, breakdownHref, suggestedOwner, alertSourceHref, alertSourceLabel, anonymousNudge, evidenceLinks, incidentDuration, incidentFacts, incidentTitle, splitDimensions } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import "../traffic/traffic.css";
import { ExternalLinks } from "../external-links";
import { BreakdownServerCaused } from "./breakdown-actions";
import { IncidentCauseSection } from "./cause";
import { IncidentActivity } from "./activity";
import { DiagnosisSection, EvidenceSection, IncidentChart } from "./evidence";
import { MinuteStrip } from "./minute-strip";
import { SuggestedOwner } from "./suggested-owner";
import { IncidentRespond } from "./respond";
import "./incidents.css";

/** The state as a small tag: Open, Acknowledged or Resolved, and Clearing once every Alert cleared. */
function StateTag({ incident }: { incident: Pick<IncidentSummary, "state" | "clear_since"> }) {
  if (autoResolveAt(incident) !== null) return <span className="inc-state inc-state--clearing">Clearing</span>;
  return <span className={`inc-state inc-state--${incident.state}`}>{STATE_LABEL[incident.state]}</span>;
}

/** When the Incident will resolve on its own, said once its Alerts all cleared. */
function Clearing({ incident, now, tz }: { incident: IncidentDetail; now: number; tz: string }) {
  const at = autoResolveAt(incident);
  if (at === null || !incident.clear_since) return null;
  const when = new Date(at).toISOString();
  return (
    <p className="inc-clearing">
      Every Alert cleared {formatAgo(incident.clear_since, now)}. It resolves on its own <span title={formatExact(when, tz)}>{at > now ? `in ${formatSpan(Math.ceil((at - now) / 1000))}` : "within a minute"}</span> unless one fires again.
    </p>
  );
}

const sourceHref = (project: string, a: IncidentAlert) => alertSourceHref(project, a.source);
const appNames = (i: IncidentSummary) => (i.apps ?? []).map((a) => a.name).join(", ");

export { IncidentsView } from "./incident-list";

const pct = (share: number) => formatPercent(share, { digits: 0 });
const plural = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`;

/**
 * The incident in one sentence, from facts read once so the page never shows two counts of the
 * same thing: how many requests failed, where, for how long, what they answered and who it hit.
 */
function Summary({ incident, facts, now }: { incident: IncidentDetail; facts: ReturnType<typeof incidentFacts>; now: number }) {
  const parts: ReactNode[] = [];
  const slow = incident.signal === "latency";
  if (facts.failures === null) parts.push(slow ? <>Requests are slow</> : <>Requests are failing</>);
  else parts.push(<b>{plural(facts.failures, slow ? "slow request" : "failed request")}</b>);
  if (facts.endpoints) parts.push(<> on <b>{plural(facts.endpoints, "endpoint")}</b></>);
  const app = appNames(incident);
  if (app) parts.push(<> of {app}</>);
  if (incident.environment) parts.push(<> in {incident.environment}</>);
  const lasted = formatSpan(incidentDuration(incident, now));
  parts.push(incident.resolved_at ? <>, over {lasted}.</> : <>, for {lasted} so far.</>);
  if (facts.status) parts.push(facts.status.share >= 0.999 ? <> All answered <b>{facts.status.label}</b>.</> : <> Mostly <b>{facts.status.label}</b> ({pct(facts.status.share)}).</>);
  if (facts.consumers) parts.push(<> <b>{plural(facts.consumers, "consumer")}</b> hit.</>);
  else if (facts.anonymousShare !== null) parts.push(<> No identified consumer was hit.</>);
  return <p className="inc-summary">{parts.map((p, i) => <span key={i}>{p}</span>)}</p>;
}

/**
 * What the failures have in common. A trait every failure shares is said once, as a tag; a
 * dimension where they spread shows its top values with their share, flagged when a value fails
 * far more than its share of normal traffic. Replaces separate impact and breakdown tables.
 */
function SharedTraits({ project, incident, breakdowns, impact, now }: { project: string; incident: IncidentDetail; breakdowns: IncidentBreakdowns | null; impact: IncidentImpact | null; now: number }) {
  if (breakdowns === null) return <p className="inc-note">We couldn’t load what the failures have in common just now.</p>;
  if (!breakdowns.computed) return <p className="inc-note">This fills in a few minutes after the incident opens.</p>;
  const { common, split } = splitDimensions(breakdowns.dimensions);
  if (common.length === 0 && split.length === 0) return <p className="inc-note">No failed responses to compare.</p>;
  const consumers = impact?.consumers ?? [];
  const nudge = impact ? anonymousNudge(impact.anonymous) : null;
  return (
    <>
      {common.length > 0 ? (
        <dl className="inc-common" aria-label="Every failure had">
          {common.map(({ dimension, value }) => (
            <div key={dimension}>
              <dt>{DIMENSION_LABEL[dimension]}</dt>
              <dd title={value.label}>{value.label}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {split.map(({ dimension, values }) => {
        // A flag on every value says nothing; flag only the values that stand out from the rest.
        const flag = values.some((v) => !v.highlighted);
        return (
        <table key={dimension} className="inc-split" aria-label={`Failures by ${DIMENSION_LABEL[dimension].toLowerCase()}`}>
          <thead>
            <tr>
              <th scope="col">{DIMENSION_LABEL[dimension]}</th>
              <th scope="col" className="inc-split__bar">
                <span className="inc-sr">Share of failures</span>
              </th>
              <th scope="col" className="tr-num">
                Failures
              </th>
            </tr>
          </thead>
          <tbody>
            {values.map((v) => (
              <tr key={v.value}>
                <th scope="row">
                  <SplitLabel href={breakdownHref(project, incident, dimension, v.value, now)} label={v.label} dimension={DIMENSION_LABEL[dimension].toLowerCase()} />
                  {flag && v.highlighted && v.lift >= 1.5 ? <span className="inc-split__hot" title={`${pct(v.failure_share)} of failures, ${pct(v.traffic_share)} of normal traffic`}>{v.lift >= 10 ? "10×+" : `${v.lift.toFixed(1)}×`} usual</span> : null}
                  {dimension === "message" ? <BreakdownServerCaused project={project} value={v} /> : null}
                </th>
                <td className="inc-split__bar">
                  <span className="inc-split__track" aria-hidden="true">
                    <span style={{ width: `${Math.max(2, Math.round(v.failure_share * 100))}%` }} />
                  </span>
                  <span className="inc-split__pct">{pct(v.failure_share)}</span>
                </td>
                <td className="tr-num">{formatCount(v.failures)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        );
      })}
      {consumers.length > 0 ? (
        <table className="inc-split" aria-label="Consumers hit">
          <thead>
            <tr>
              <th scope="col">Consumer</th>
              <th scope="col" className="inc-split__bar">
                Last hit
              </th>
              <th scope="col" className="tr-num">
                Failures
              </th>
            </tr>
          </thead>
          <tbody>
            {consumers.slice(0, 5).map((c) => (
              <tr key={c.id}>
                <th scope="row">{c.name || c.id}</th>
                <td className="inc-split__bar inc-actor">{formatAgo(c.last_at, now)}</td>
                <td className="tr-num">
                  {formatCount(c.failures)} <span className="inc-actor">of {formatCount(c.requests)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {nudge ? <p className="inc-note">{nudge}</p> : null}
    </>
  );
}

/** A breakdown value, as a link to its requests in Explore when Explore can filter on it. */
function SplitLabel({ href, label, dimension }: { href: string | null; label: string; dimension: string }) {
  if (!href) {
    return (
      <span className="inc-split__label" title={label}>
        {label}
      </span>
    );
  }
  return (
    <Link className="inc-split__label inc-split__link" href={href} title={`See the requests with ${dimension} ${label}`}>
      {label}
    </Link>
  );
}

type AlertGroup = { key: string; alert: IncidentAlert; count: number; firing: number; endpoints: string[] };

/** Alerts of the same source in one row, with how many fired and how many still fire. */
const linkedIncidents = (incident: IncidentDetail, direction: LinkedIncident["direction"]) => (incident.linked_incidents ?? []).filter((l) => l.direction === direction);

function linkedIncidentLink(project: string, l: LinkedIncident, i: number) {
  return (
    <span key={l.id}>
      {i > 0 && ", "}
      <Link className="inc-link" href={incidentHref(project, l.ref)} title={l.title}>
        {l.reference}
      </Link>{" "}
      <span className="inc-note">{l.app}</span>
    </span>
  );
}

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
 * `/project/<project>/incidents/<ref>`: one Incident, read top to bottom as answers. The header says
 * what broke in one sentence; the action bar sits under it. Then: how it went (the chart), what the
 * failures have in common, and one failing request in full (exception, payloads, trace, logs).
 * The side column holds the cause, the alerts, the dates, links and the activity. Each fact appears
 * once.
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
  const curve = (evidence?.curve.windows ?? []).find((w) => w.around === "incident");
  const owner = !incident.assignee && incident.state !== "resolved" ? suggestedOwner(evidence ?? null, assignees ?? []) : null;
  const facts = incidentFacts(breakdowns, impact, curve ? (curve.points ?? []).reduce((n, p) => n + p.failures, 0) : null);
  return (
    <div className="page inc inc-detail">
      <header className="inc-head">
        <p className="inc-head__ref">
          <span className="inc-ref">{incident.reference}</span>
          <StateTag incident={incident} />
          {incident.muted ? <span className="inc-sev">Muted</span> : null}
          <span className="inc-actor" title={formatExact(incident.started_at, tz)}>
            started {formatAgo(incident.started_at, now)}
          </span>
        </p>
        <h1 className="inc-head__title">{incidentTitle(incident.title)}</h1>
        <Summary incident={incident} facts={facts} now={now} />
        <Clearing incident={incident} now={now} tz={tz} />
        {curve?.points?.length ? <MinuteStrip points={curve.points} tz={tz} /> : null}
      </header>

      <IncidentRespond project={project} incidentRef={incident.ref} state={incident.state} title={incident.title} severity={incident.severity} resolveOnDeploy={Boolean(incident.resolve_on_deploy_since)} quiet={Boolean(incident.quiet)} assignee={incident.assignee} assignees={assignees} />
      {owner ? <SuggestedOwner project={project} incidentRef={incident.ref} member={owner.member} sha={owner.commit.sha} /> : null}

      <div className="inc-layout">
        <div className="inc-main">
          <DiagnosisSection project={project} evidence={evidence ?? null} />

          <section className="inc-section" aria-labelledby="inc-chart-h">
            <h2 id="inc-chart-h">Failures over time</h2>
            <IncidentChart evidence={evidence} tz={tz} />
          </section>

          <section className="inc-section" aria-labelledby="inc-traits-h">
            <h2 id="inc-traits-h">What the failures have in common</h2>
            <SharedTraits project={project} incident={incident} breakdowns={breakdowns} impact={impact} now={now} />
          </section>

          <EvidenceSection project={project} evidence={evidence} links={evidenceLinks(project, incident, evidence ?? { samples: [] }, apps, now)} apps={apps} environment={incident.environment} now={now} tz={tz} />
        </div>

        <aside className="inc-side" aria-label="Incident details">
          <div className="inc-side__block">
            <IncidentCauseSection project={project} incidentRef={incident.ref} cause={incident.cause} related={incident.related_issues} />
          </div>

          <AlertsBlock project={project} alerts={incident.alerts ?? []} now={now} tz={tz} />

          <section className="inc-side__block" aria-label="Dates">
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
              {linkedIncidents(incident, "origin").length > 0 && (
                <div>
                  <dt>Likely origin</dt>
                  <dd>{linkedIncidents(incident, "origin").map((l, i) => linkedIncidentLink(project, l, i))}</dd>
                </div>
              )}
              {linkedIncidents(incident, "affects").length > 0 && (
                <div>
                  <dt>Affects</dt>
                  <dd aria-label="Affects">{linkedIncidents(incident, "affects").map((l, i) => linkedIncidentLink(project, l, i))}</dd>
                </div>
              )}
              {linkedIncidents(incident, "peer").length > 0 && (
                <div>
                  <dt>Also affected</dt>
                  <dd aria-label="Shares a Dependency with">{linkedIncidents(incident, "peer").map((l, i) => linkedIncidentLink(project, l, i))}</dd>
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

          <details className="inc-side__block inc-fold" open={(incident.links ?? []).length > 0}>
            <summary>
              Links <span className="inc-count">{(incident.links ?? []).length}</span>
            </summary>
            <ExternalLinks project={project} target={{ kind: "incident", ref: incident.ref }} links={incident.links} />
          </details>

          <IncidentActivity project={project} incidentRef={incident.ref} timeline={incident.timeline ?? []} tz={tz} />
        </aside>
      </div>
    </div>
  );
}
