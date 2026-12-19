import Link from "next/link";
import { formatCount } from "@/lib/consumers";
import { incidentHref } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import type { DeployCandidate, DiagnosisAnswer, EvidenceStack, IncidentEvidence, LinkedIncident, NamedApp, OriginDetail, ServerStackFrame, SharedDependency } from "@/lib/identity";
import { type EvidenceLink, curveShape, logsKept } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { sourceHref } from "@/lib/repository";
import { FailingRequests } from "./failing-requests";
import { SuspectCommitsBlock } from "./suspect-commits";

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
  return (
    <figure className="inc-chart">
      <figcaption className="inc-chart__head">
        <span className="inc-legend inc-legend--req">Requests</span>
        <span className="inc-legend inc-legend--fail">Failures</span>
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

const DIAGNOSIS_ROWS = [
  { key: "origin", label: "Origin" },
  { key: "suspect_deploy", label: "Suspect deploy" },
  { key: "code", label: "Code" },
] as const;
const DIAGNOSIS_STATE: Record<DiagnosisAnswer["state"], string> = { found: "Found", ruled_out: "Ruled out", not_known: "Not known" };

function percent(rate: number | undefined): string {
  return `${Math.round((rate ?? 0) * 1000) / 10}%`;
}

function beforeStart(deployedAt: string, start: string): string {
  const minutes = Math.round((new Date(start).getTime() - new Date(deployedAt).getTime()) / 60_000);
  if (minutes < 1) return "when the incident started";
  if (minutes < 60) return `${minutes} min before the incident started`;
  return `${Math.round(minutes / 60)} h before the incident started`;
}

function deployRates(c: DeployCandidate): string {
  const n = c.numbers ?? {};
  if (c.basis === "side_by_side") return `${c.release} fails ${percent(n.new_rate)}, ${c.previous} fails ${percent(n.previous_rate)}`;
  return `${c.release} fails ${percent(n.new_rate)}, ${percent(n.before_rate)} in the hour before`;
}

function deployLabel(c: DeployCandidate): string {
  return c.commit ? `${c.release} (${c.commit.slice(0, 7)})` : c.release;
}

/** The Release and commit, when it deployed and both failure rates of the Suspect deploy, and the other Deploys of the hour. */
function SuspectDeployDetail({ deploys, start }: { deploys: DeployCandidate[]; start: string }) {
  const shown = deploys.find((c) => c.suspect) ?? deploys[0];
  if (!shown) return null;
  const others = deploys.filter((c) => c !== shown);
  return (
    <span className="inc-diagnosis__detail">
      {deployLabel(shown)} deployed {beforeStart(shown.deployed_at, start)} · {deployRates(shown)}
      {others.length > 0 ? ` · also deployed: ${others.map((c) => `${deployLabel(c)} ${beforeStart(c.deployed_at, start)}`).join(", ")}` : ""}
      {sourceHref(shown.compare_url) ? (
        <>
          {" · "}
          <a className="inc-link" href={sourceHref(shown.compare_url) ?? undefined} target="_blank" rel="noreferrer noopener">
            Compare changes
          </a>
        </>
      ) : null}
    </span>
  );
}

/** The places failing traces start in with their shares, under an Origin that is not the only candidate. */
function OriginIncident({ project, incident }: { project: string; incident: LinkedIncident }) {
  return (
    <Link className="inc-link" href={incidentHref(project, incident.ref)}>
      Likely origin: {incident.app} {incident.reference}
    </Link>
  );
}

/** The other Incidents failing on the same Dependency, and the Consumers hurt across all of them. */
function AlsoAffected({ project, shared, peers }: { project: string; shared: SharedDependency; peers: LinkedIncident[] }) {
  const consumers = `${shared.consumers} ${shared.consumers === 1 ? "consumer" : "consumers"}`;
  return (
    <span className="inc-diagnosis__detail" aria-label="Also affected">
      Also affected:{" "}
      {peers.map((l, i) => (
        <span key={l.id}>
          {i > 0 && ", "}
          <Link className="inc-link" href={incidentHref(project, l.ref)} title={l.title}>
            {l.app} ({l.reference})
          </Link>
        </span>
      ))}
      {` · ${consumers} across ${shared.incidents} Incidents${shared.anonymous.failures > 0 ? ", plus anonymous traffic" : ""}`}
    </span>
  );
}

function OriginCandidates({ detail }: { detail: OriginDetail }) {
  if (detail.candidates.length < 2) return null;
  return (
    <span className="inc-diagnosis__detail" aria-label="Origin candidates">
      {detail.candidates.map((c) => `${c.app} ${Math.round(c.share * 100)}%`).join(" · ")} of {detail.failing_traces} failing traces
    </span>
  );
}

const frameLocation = (f: ServerStackFrame) => `${f.file ?? ""}${f.line ? `:${f.line}` : ""}`;
const frameName = (f: ServerStackFrame) => [f.module, f.function].filter(Boolean).join(".");

/**
 * The Cause's frames under the Code row, in-app first with the top in-app frame emphasized, and a
 * link to the Cause in the side column instead of repeating its title. The text comes from the
 * monitored app, so it is only ever rendered as text.
 */
function CodeFrames({ stack }: { stack: EvidenceStack }) {
  const exception = stack.stack.exceptions.find((e) => e.frames.some((f) => f.in_app)) ?? stack.stack.exceptions[0];
  const frames = (exception?.frames ?? []).filter((f) => f.in_app);
  const rest = (exception?.frames ?? []).filter((f) => !f.in_app);
  return (
    <div className="inc-diagnosis__frames">
      <a className="inc-link" href="#cause">
        See the Cause
      </a>
      <ol aria-label="Frames" className="inc-frames" data-untrusted={stack.untrusted}>
        {[...frames, ...rest].map((f, i) => (
          <li key={i} className="inc-frames__frame" data-in-app={f.in_app} data-top={i === 0 && f.in_app}>
            {sourceHref(f.url) ? (
              <a className="inc-link" href={sourceHref(f.url) ?? undefined} target="_blank" rel="noreferrer noopener">
                <code>{frameLocation(f)}</code>
              </a>
            ) : (
              <code>{frameLocation(f)}</code>
            )}{" "}
            <span>{frameName(f)}</span>
            {f.source ? <code className="inc-frames__source">{f.source.trim()}</code> : null}
            {f.source_map_missing ? <span className="inc-note"> Source map not uploaded</span> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

const peersOf = (evidence: IncidentEvidence) => (evidence.links ?? []).filter((l) => l.direction === "peer");

/**
 * The Incident's Diagnosis: where the failures start, which deploy changed things and which code
 * fails, each with its state and reason and a link to the setup that would answer it. Nothing
 * renders for Evidence without a Diagnosis (schema version 1).
 */
export function DiagnosisSection({ project, evidence }: { project: string; evidence: IncidentEvidence | null }) {
  if (!evidence?.diagnosis) return null;
  const diagnosis = evidence.diagnosis;
  return (
    <section className="inc-section" aria-labelledby="inc-diagnosis-h">
      <h2 id="inc-diagnosis-h">Diagnosis</h2>
      <ul className="inc-diagnosis">
        {DIAGNOSIS_ROWS.map(({ key, label }) => {
          const answer = diagnosis[key];
          return (
            <li key={key} className="inc-diagnosis__row" data-state={answer.state}>
              <span className="inc-diagnosis__label">{label}</span>
              <span className="inc-diagnosis__state">{DIAGNOSIS_STATE[answer.state]}</span>
              <span className="inc-diagnosis__reason">{answer.reason}</span>
              {key === "origin" && diagnosis.origin_detail ? <OriginCandidates detail={diagnosis.origin_detail} /> : null}
              {key === "origin" && diagnosis.shared_dependency && peersOf(evidence).length > 0 ? (
                <AlsoAffected project={project} shared={diagnosis.shared_dependency} peers={peersOf(evidence)} />
              ) : null}
              {key === "origin" && diagnosis.origin_detail?.incident ? <OriginIncident project={project} incident={diagnosis.origin_detail.incident} /> : null}
              {key === "suspect_deploy" && diagnosis.deploys?.length ? <SuspectDeployDetail deploys={diagnosis.deploys} start={evidence.window.start} /> : null}
              {answer.setup ? (
                <Link className="inc-link" href={`/project/${project}${answer.setup.path}`}>
                  {answer.setup.label}
                </Link>
              ) : null}
              {answer.stack ? <CodeFrames stack={answer.stack} /> : null}
              {key === "code" ? <SuspectCommitsBlock project={project} suspects={answer.suspects} /> : null}
            </li>
          );
        })}
      </ul>
    </section>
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
        <h2 id="inc-evidence-h">A failing request</h2>
        {evidence?.captured ? (
          <p className="inc-actor" title={`Evidence version ${evidence.version} · redaction ${evidence.redaction_version}${evidence.truncated ? " · cut to fit its size cap" : ""}`}>
            {evidence.frozen ? "Kept when the incident resolved" : "Refreshed every 5 minutes"} · captured <span title={formatExact(evidence.captured_at, tz)}>{formatAgo(evidence.captured_at, now)}</span>
          </p>
        ) : null}
      </div>
      {evidence === null ? (
        <p className="inc-note">We couldn’t load the evidence just now.</p>
      ) : !evidence.captured ? (
        <p className="inc-note">Evidence is captured when the incident opens and refreshes every 5 minutes while it is open.</p>
      ) : (
        <FailingRequests project={project} samples={evidence.samples ?? []} apps={apps} environment={environment} tz={tz} logsKept={logsKept(evidence.schema_version)} />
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
