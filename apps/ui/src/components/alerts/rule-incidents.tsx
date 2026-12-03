"use client";

import Link from "next/link";
import { incidentHref } from "@/lib/alerts";
import type { IncidentSummary } from "@/lib/identity";
import { STATE_LABEL } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { useTimeZone } from "@/lib/time-zone-context";

/** The Incidents one alert rule's Alerts joined, newest first, each linking to its Incident. `incidents` is null when they could not be loaded. */
export function RuleIncidents({ project, incidents }: { project: string; incidents: IncidentSummary[] | null }) {
  const tz = useTimeZone();
  return (
    <section className="os-card" aria-labelledby="rule-incidents-h">
      <div className="os-card__head">
        <h2 id="rule-incidents-h">Recent incidents</h2>
        <p>Incidents this rule opened or joined.</p>
      </div>
      <div className="os-card__body">
        {incidents === null ? (
          <p className="ob-err" role="alert">
            We couldn’t load this rule’s incidents just now. Reload the page to try again.
          </p>
        ) : incidents.length === 0 ? (
          <p className="al-hint">This rule has not opened an incident yet.</p>
        ) : (
          <ul className="al-incidents" aria-label="Recent incidents">
            {incidents.map((i) => (
              <li key={i.id}>
                <Link className="al-name" href={incidentHref(project, i.ref)}>
                  <span className="al-mono">{i.reference}</span> {i.title}
                </Link>
                <span className="al-meta">
                  {STATE_LABEL[i.state]} · started {formatExact(i.started_at, tz)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
