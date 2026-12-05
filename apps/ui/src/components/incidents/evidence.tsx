import Link from "next/link";
import { formatCount } from "@/lib/consumers";
import { formatAgo } from "@/lib/first-data";
import type { IncidentEvidence, NamedApp } from "@/lib/identity";
import { type EvidenceLink, curveShape } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { FailingRequests } from "./failing-requests";

const CURVE_WIDTH = 720;
const CURVE_HEIGHT = 140;
const AROUND_LABEL = { start: "Around the start", end: "Around the end", incident: "Around the incident" } as const;

const clock = (iso: string, tz: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz }).format(new Date(iso));

/**
 * The Incident's chart, first thing under the header: requests and failures a minute across the
 * incident, with the time each Alert fired shaded. It reads the Evidence's metric curve, so it
 * stays after the raw requests expire. `evidence` null or not captured yet shows a note instead.
 */
export function IncidentChart({ evidence, tz }: { evidence: IncidentEvidence | null; tz: string }) {
  if (evidence === null) return <p className="inc-note">We couldn’t load the chart just now.</p>;
  if (!evidence.captured) return <p className="inc-note">The chart appears when the evidence is captured, a moment after the incident opens.</p>;
  const windows = (evidence.curve.windows ?? []).filter((w) => (w.points ?? []).length > 0);
  const w = windows.find((x) => x.around === "incident") ?? windows[0];
  if (!w) return <p className="inc-note">No traffic was recorded around the incident.</p>;
  const shape = curveShape(w, evidence.curve.alert_bands, CURVE_WIDTH, CURVE_HEIGHT);
  const points = w.points ?? [];
  const failures = points.reduce((n, p) => n + p.failures, 0);
  const requests = points.reduce((n, p) => n + p.requests, 0);
  return (
    <figure className="inc-chart">
      <figcaption className="inc-chart__head">
        <span className="inc-chart__title">{AROUND_LABEL[w.around]}</span>
        <span className="inc-legend inc-legend--req">Requests {formatCount(requests)}</span>
        <span className="inc-legend inc-legend--fail">Failures {formatCount(failures)}</span>
        {shape.bands.length > 0 ? <span className="inc-legend inc-legend--band">Alert firing</span> : null}
      </figcaption>
      <div className="inc-chart__plot">
        <span className="inc-chart__y" aria-hidden="true">
          <span>{formatCount(shape.max)}/min</span>
          <span>0</span>
        </span>
        <svg viewBox={`0 0 ${CURVE_WIDTH} ${CURVE_HEIGHT}`} role="img" aria-label={`Metric curve ${AROUND_LABEL[w.around].toLowerCase()}`} preserveAspectRatio="none">
          <line className="inc-chart__grid" x1={0} x2={CURVE_WIDTH} y1={CURVE_HEIGHT / 2} y2={CURVE_HEIGHT / 2} />
          <line className="inc-chart__grid" x1={0} x2={CURVE_WIDTH} y1={CURVE_HEIGHT - 0.5} y2={CURVE_HEIGHT - 0.5} />
          {shape.bands.map((b) => (
            <rect key={b.alertId} className="inc-curve__band" x={b.x} y={0} width={b.width} height={CURVE_HEIGHT} data-alert={b.alertId}>
              <title>{b.name ? `Alert: ${b.name}` : "Alert"}</title>
            </rect>
          ))}
          <polyline className="inc-curve__requests" points={shape.requests} fill="none" />
          <polyline className="inc-curve__failures" points={shape.failures} fill="none" />
        </svg>
      </div>
      <div className="inc-chart__x" aria-hidden="true">
        <span>{clock(w.from, tz)}</span>
        <span>{clock(w.to, tz)}</span>
      </div>
    </figure>
  );
}

/**
 * What explains the Incident, frozen at resolve: the worst, first and latest failing request with
 * their payloads and traces, and links to the pages it came from. It is what the API returns in
 * one call, and it stays after the raw requests expire. `evidence` is null when the API could not
 * answer.
 */
export function EvidenceSection({
  project,
  evidence,
  links,
  apps,
  environment,
  now,
  tz,
}: {
  project: string;
  evidence: IncidentEvidence | null;
  links: EvidenceLink[];
  apps: NamedApp[];
  environment: string;
  now: number;
  tz: string;
}) {
  return (
    <section id="evidence" className="inc-section" aria-labelledby="inc-evidence-h">
      <div className="inc-section__head">
        <h2 id="inc-evidence-h">Evidence</h2>
        {evidence?.captured ? (
          <p className="inc-note">
            Version {evidence.version} · {evidence.frozen ? "frozen when the incident resolved" : "refreshed every 5 minutes while the incident is open"} · captured{" "}
            <span title={formatExact(evidence.captured_at, tz)}>{formatAgo(evidence.captured_at, now)}</span> · redaction {evidence.redaction_version}
            {evidence.truncated ? " · cut to fit its size cap" : ""}
          </p>
        ) : null}
      </div>
      {evidence === null ? (
        <p className="inc-note">We couldn’t load the evidence just now.</p>
      ) : !evidence.captured ? (
        <p className="inc-note">Evidence is captured when the incident opens and refreshes every 5 minutes while it is open.</p>
      ) : (
        <FailingRequests project={project} samples={evidence.samples ?? []} apps={apps} environment={environment} tz={tz} />
      )}
      <EvidenceLinks links={links} />
    </section>
  );
}

function EvidenceLinks({ links }: { links: EvidenceLink[] }) {
  return (
    <nav className="inc-evidence-links" aria-label="Evidence links">
      {links.map((l) => (
        <Link key={l.label} className="inc-link" href={l.href}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
