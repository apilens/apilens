import Link from "next/link";
import { formatCount } from "@/lib/consumers";
import { formatAgo } from "@/lib/first-data";
import type { EvidenceSample, EvidenceSpan, IncidentEvidence, TraceSpan } from "@/lib/identity";
import { type EvidenceLink, SAMPLE_LABEL, curveShape } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { spanFailed, waterfall } from "@/lib/request-detail";
import { formatLatency } from "@/lib/traffic";

const CURVE_WIDTH = 480;
const CURVE_HEIGHT = 80;
const AROUND_LABEL = { start: "Around the start", end: "Around the end", incident: "Around the incident" } as const;

const asSpan = (s: EvidenceSpan): TraceSpan => ({ ...s, events: s.events ?? [], links: [] });

function Trace({ sample }: { sample: EvidenceSample }) {
  const spans = (sample.trace ?? []).map(asSpan);
  const { rows } = waterfall(spans);
  if (rows.length === 0) return <p className="inc-note">This request has no trace.</p>;
  return (
    <ol className="inc-trace" aria-label={`Trace of the ${sample.role} failing request`}>
      {rows.map((r) => (
        <li key={r.span.span_id} className={spanFailed(r.span) ? "inc-trace__row is-failed" : "inc-trace__row"}>
          <span className="inc-trace__name" style={{ paddingLeft: `${r.depth * 14}px` }} title={r.span.name}>
            {r.span.name || r.span.span_id}
          </span>
          <span className="inc-trace__track" aria-hidden="true">
            <span className="inc-trace__bar" style={{ left: `${r.offset}%`, width: `max(2px, ${r.width}%)` }} />
          </span>
          <span className="inc-trace__dur">{formatLatency(r.span.duration_ms)}</span>
        </li>
      ))}
    </ol>
  );
}

function Sample({ sample, tz }: { sample: EvidenceSample; tz: string }) {
  const r = sample.request;
  const parts = [
    ["Request headers", r.request_headers],
    ["Request body", r.request_payload],
    ["Response headers", r.response_headers],
    ["Response body", r.response_payload],
  ].filter(([, text]) => text);
  return (
    <section className="inc-sample" aria-label={SAMPLE_LABEL[sample.role]}>
      <h3>{SAMPLE_LABEL[sample.role]}</h3>
      <p className="inc-sample__line">
        <span className="inc-ref">
          {r.method} {r.raw_path || r.path}
        </span>{" "}
        {r.status_code} · {formatLatency(r.response_time_ms)} · <time title={formatExact(r.timestamp, tz)}>{formatExact(r.timestamp, tz)}</time>
      </p>
      {parts.map(([label, text]) => (
        <details key={label} className="inc-sample__part">
          <summary>{label}</summary>
          <pre>{text}</pre>
        </details>
      ))}
      <Trace sample={sample} />
    </section>
  );
}

function Curve({ evidence }: { evidence: IncidentEvidence }) {
  const windows = (evidence.curve.windows ?? []).filter((w) => (w.points ?? []).length > 0);
  if (windows.length === 0) return <p className="inc-note">No traffic was recorded around the incident.</p>;
  return (
    <div className="inc-curves">
      {windows.map((w) => {
        const shape = curveShape(w, evidence.curve.alert_bands, CURVE_WIDTH, CURVE_HEIGHT);
        return (
          <figure key={w.around} className="inc-curve">
            <figcaption>
              {AROUND_LABEL[w.around]} · up to {formatCount(shape.max)} requests a minute
            </figcaption>
            <svg viewBox={`0 0 ${CURVE_WIDTH} ${CURVE_HEIGHT}`} role="img" aria-label={`Metric curve ${AROUND_LABEL[w.around].toLowerCase()}`} preserveAspectRatio="none">
              {shape.bands.map((b) => (
                <rect key={b.alertId} className="inc-curve__band" x={b.x} y={0} width={b.width} height={CURVE_HEIGHT} data-alert={b.alertId}>
                  <title>{b.name ? `Alert: ${b.name}` : "Alert"}</title>
                </rect>
              ))}
              <polyline className="inc-curve__requests" points={shape.requests} fill="none" />
              <polyline className="inc-curve__failures" points={shape.failures} fill="none" />
            </svg>
          </figure>
        );
      })}
    </div>
  );
}

/**
 * What explains the Incident, frozen at resolve: the first, latest and worst failing request with
 * their traces, the metric curve with Alert bands, and links to the pages it came from. It is
 * what the API returns in one call, and it stays after the raw requests expire. `evidence` is null
 * when the API could not answer.
 */
export function EvidenceSection({ evidence, links, now, tz }: { evidence: IncidentEvidence | null; links: EvidenceLink[]; now: number; tz: string }) {
  if (evidence === null) {
    return (
      <>
        <h2>Evidence</h2>
        <p className="inc-note">We couldn’t load the evidence just now.</p>
      </>
    );
  }
  if (!evidence.captured) {
    return (
      <>
        <h2>Evidence</h2>
        <p className="inc-note">Evidence is captured when the incident opens and refreshes every 5 minutes while it is open.</p>
        <EvidenceLinks links={links} />
      </>
    );
  }
  const samples = evidence.samples ?? [];
  return (
    <>
      <h2>Evidence</h2>
      <p className="inc-note">
        Version {evidence.version} · {evidence.frozen ? "frozen when the incident resolved" : "refreshed every 5 minutes while the incident is open"} · captured{" "}
        <span title={formatExact(evidence.captured_at, tz)}>{formatAgo(evidence.captured_at, now)}</span> · redaction {evidence.redaction_version}
        {evidence.truncated ? " · cut to fit its size cap" : ""}
      </p>
      {samples.length === 0 ? <p className="inc-note">No failing requests were captured.</p> : samples.map((s) => <Sample key={s.role} sample={s} tz={tz} />)}
      <h3 className="inc-sub">Metric curve</h3>
      <Curve evidence={evidence} />
      <EvidenceLinks links={links} />
    </>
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
