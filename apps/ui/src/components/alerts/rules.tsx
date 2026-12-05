"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { RULES_LOAD_FAILED, RULES_READ_ONLY, channelsHref, filterParts, formatMetric, incidentHref, metricLabel, newRuleHref, ruleHref, ruleSummary, rulesHref, scheduleText } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import type { AlertRule, DetectorSetting, IncidentSummary } from "@/lib/identity";
import { STATE_LABEL } from "@/lib/incidents";
import { parsePage, slicePage } from "@/lib/pagination";
import { useCan } from "@/lib/permissions";
import { projectHref } from "@/lib/routes";
import { ObIcon } from "../onboarding/ob";
import { Pagination } from "../pagination/pagination";
import { EmptyState, ErrorState } from "../states";
import { AlertsHeader, StatusBadge } from "./common";

/**
 * `/project/<project>/incidents/rules` (#610): every monitor of the project in one list, the alert
 * rules first and then the built-in Detectors. Each row says what it is, what it watches, the last
 * Incident it opened or joined, who it notifies and where it stands now. Project admins
 * (`alerts.manage`) create and edit rules; everyone else sees them read-only. `rules` is null when
 * the API could not answer; `apps` and `channels` name ids (empty when unknown). `lastIncidents`
 * holds each rule's newest Incident (null for none or unknown); `detectors` is null when they could
 * not be read or are not released.
 */
export function RulesView({
  project,
  rules,
  apps,
  channels,
  lastIncidents = {},
  detectors = null,
}: {
  project: string;
  rules: AlertRule[] | null;
  apps: Record<string, string>;
  channels: Record<string, string>;
  lastIncidents?: Record<string, IncidentSummary | null>;
  detectors?: DetectorSetting[] | null;
}) {
  const manage = useCan("alerts.manage").allowed;
  const params = useSearchParams();
  const { rows: shown, window } = slicePage(rules ?? [], parsePage(params));
  const now = Date.now();
  return (
    <div className="page al al-list">
      <AlertsHeader section="Alert rules" lead="What watches this project: your alert rules and the built-in Detectors. Each one opens an incident when it breaches.">
        {/* Channels live in Project settings; rules pick from them (#998). */}
        <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={channelsHref(project)}>
          Notification channels
        </Link>
        {manage && rules !== null ? (
          <Link className="ah-btn ah-btn--primary ah-btn--sm" href={newRuleHref(project)}>
            New rule
          </Link>
        ) : null}
      </AlertsHeader>

      {manage ? null : (
        <p className="os-note">
          <ObIcon name="lock" />
          <span>{RULES_READ_ONLY}</span>
        </p>
      )}
      {rules === null ? (
        <ErrorState text={RULES_LOAD_FAILED} href={rulesHref(project)} />
      ) : rules.length === 0 ? (
        <EmptyState>
          No alert rules yet.{" "}
          {manage ? (
            <>
              Create one to be told when error rate, latency or traffic crosses a threshold. Notifications go to the{" "}
              <Link className="cp-link" href={channelsHref(project)}>
                notification channels
              </Link>{" "}
              you pick.
            </>
          ) : (
            "A project admin can create one."
          )}
        </EmptyState>
      ) : (
        <div className="al-card">
          <table className="al-table al-monitors" aria-label="Alert rules">
            <thead>
              <tr>
                <th scope="col">Rule</th>
                <th scope="col">Type</th>
                <th scope="col">Last incident</th>
                <th scope="col">Notifies</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <RuleRow key={r.id} project={project} rule={r} app={apps[r.app_id]} channels={channels} last={lastIncidents[r.id] ?? null} now={now} />
              ))}
            </tbody>
          </table>
          <Pagination pathname={rulesHref(project)} params={params} total={window.total} label="Alert rule pages" />
        </div>
      )}

      {detectors && detectors.length > 0 ? (
        <section className="al-monitor-group" aria-labelledby="al-built-in-h">
          <div className="al-monitor-group__head">
            <h2 id="al-built-in-h">Built-in Detectors</h2>
            <Link className="cp-link" href={projectHref(project, "settings", "detectors")}>
              Detector settings
            </Link>
          </div>
          <div className="al-card">
            <table className="al-table al-monitors" aria-label="Built-in Detectors">
              <thead>
                <tr>
                  <th scope="col">Detector</th>
                  <th scope="col">Type</th>
                  <th scope="col">Watches</th>
                  <th scope="col">Notifies</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {detectors.map((d) => (
                  <tr key={d.key}>
                    <td className="al-first">
                      <Link className="al-name" href={projectHref(project, "settings", "detectors")}>
                        {d.name}
                      </Link>
                      <span className="al-meta">Every app and environment{(d.apps ?? []).length > 0 ? ` · ${(d.apps ?? []).length} app overrides` : ""}</span>
                    </td>
                    <td data-label="Type">
                      <span className="al-type">Detector</span>
                    </td>
                    <td data-label="Watches">{d.description}</td>
                    <td data-label="Notifies">All channels</td>
                    <td data-label="Status">{d.enabled ? <span className="ah-badge ah-badge--ok">On</span> : <span className="ah-badge al-badge--none">Off</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function RuleRow({ project, rule: r, app, channels, last, now }: { project: string; rule: AlertRule; app: string | undefined; channels: Record<string, string>; last: IncidentSummary | null; now: number }) {
  const filters = filterParts(r);
  const names = (r.channel_ids ?? []).map((id) => channels[id] ?? "Unknown channel");
  return (
    <tr>
      <td className="al-first">
        <Link className="al-name" href={ruleHref(project, r.id)}>
          {r.name}
        </Link>
        <span className="al-meta">
          {app ?? "Unknown app"} · {r.environment}
          {filters.length ? ` · ${filters.join(", ")}` : ""}
        </span>
        <span className="al-meta">
          {ruleSummary(r)}, checked {scheduleText(r)}
        </span>
      </td>
      <td data-label="Type">
        <span className="al-type">Alert rule</span>
        <span className="al-meta">{metricLabel(r.metric)}</span>
      </td>
      <td data-label="Last incident">
        {last ? (
          <>
            <Link className="al-name al-name--sm" href={incidentHref(project, last.ref)}>
              <span className="al-mono">{last.reference}</span> {last.title}
            </Link>
            <span className="al-meta">
              {STATE_LABEL[last.state]} · started {formatAgo(last.started_at, now)}
            </span>
          </>
        ) : (
          <span className="al-muted">None yet</span>
        )}
      </td>
      <td data-label="Notifies">
        {names.length ? (
          names.join(", ")
        ) : (
          // Nobody is notified for this rule: link to its Notify section to pick a channel (#978).
          <Link className="cp-link" href={`${ruleHref(project, r.id)}#notify`}>
            No channels
          </Link>
        )}
      </td>
      <td data-label="Status">
        {!r.enabled ? (
          <span className="ah-badge al-badge--none">Disabled</span>
        ) : r.state ? (
          <>
            <StatusBadge status={r.state.status} />
            <span className="al-meta al-mono">Now {formatMetric(r.metric, r.state.value)}</span>
          </>
        ) : (
          <span className="al-muted">Not evaluated yet</span>
        )}
      </td>
    </tr>
  );
}
