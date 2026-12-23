"use client";

import Link from "next/link";
import { filterParts, formatMetric, formatSpan, incidentHref, ruleSummary, scheduleText } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import type { AlertRule, IncidentSummary, NotificationChannel } from "@/lib/identity";
import { STATE_LABEL } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { useTimeZone } from "@/lib/time-zone-context";
import { StatusBadge } from "./common";

/** The Incidents one alert rule's Alerts joined, newest first, each linking to its Incident. `incidents` is null when they could not be loaded. */
export function RuleIncidents({ project, incidents }: { project: string; incidents: IncidentSummary[] | null }) {
  const tz = useTimeZone();
  return (
    <section className="al-panel" aria-labelledby="rule-incidents-h">
      <div className="al-panel__head">
        <h2 id="rule-incidents-h">Recent incidents</h2>
        <p>Incidents this rule opened or joined, newest first.</p>
      </div>
      {incidents === null ? (
        <p className="ob-err" role="alert">
          We couldn’t load this rule’s incidents just now. Reload the page to try again.
        </p>
      ) : incidents.length === 0 ? (
        <p className="al-hint">This rule has not opened an incident yet.</p>
      ) : (
        <ul className="al-incidents al-incidents--rows" aria-label="Recent incidents">
          {incidents.map((i) => (
            <li key={i.id}>
              <Link className="al-name" href={incidentHref(project, i.ref)}>
                <span className="al-mono">{i.reference}</span> {i.title}
              </Link>
              <span className={`ah-badge al-state ah-badge--${i.state}`}>{STATE_LABEL[i.state]}</span>
              <span className="al-meta">started {formatExact(i.started_at, tz)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * The top of one alert rule's page: where it stands now, then what it does written out as
 * sentences (Detect, Notify, Resolve), the way a person would describe the rule. The form under it
 * changes the same settings.
 */
export function RuleOverview({ rule: r, app, channels }: { rule: AlertRule; app: string; channels: NotificationChannel[] | null }) {
  const now = Date.now();
  const filters = filterParts(r);
  const names = (r.channel_ids ?? []).map((id) => (channels ?? []).find((c) => c.id === id)?.name ?? "an unknown channel");
  return (
    <section className="al-overview" aria-label="Rule overview">
      <div className="al-overview__state">
        {!r.enabled ? <span className="ah-badge ah-badge--dot">Disabled</span> : r.state ? <StatusBadge status={r.state.status} /> : <span className="ah-badge ah-badge--dot">Not evaluated yet</span>}
        {r.enabled && r.state ? (
          <span className="al-meta">
            Now <span className="al-mono">{formatMetric(r.metric, r.state.value)}</span> · checked {formatAgo(r.state.evaluated_at, now)}
          </span>
        ) : null}
      </div>
      <dl className="al-sentences">
        <div>
          <dt>Detect</dt>
          <dd>
            {ruleSummary(r)} on {app} in {r.environment}
            {filters.length ? ` (${filters.join(", ")})` : ""}, checked {scheduleText(r)}.
          </dd>
        </div>
        <div>
          <dt>Notify</dt>
          <dd>
            {names.length ? names.join(", ") : "Nobody"}
            {r.notify_after_s > 0 ? ` once the breach has held for ${formatSpan(r.notify_after_s)}.` : " as soon as it breaches."}
          </dd>
        </div>
        <div>
          <dt>Resolve</dt>
          <dd>{r.resolve_after_s > 0 ? `When the metric has been clear for ${formatSpan(r.resolve_after_s)}.` : "As soon as the metric is clear."}</dd>
        </div>
      </dl>
    </section>
  );
}
