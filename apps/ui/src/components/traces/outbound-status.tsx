import { formatCount } from "@/lib/consumers";
import { depFilter } from "@/lib/dependencies";
import { type DependencyRow, identity } from "@/lib/identity";
import { formatEstimate } from "@/lib/estimates";
import { ESTIMATED_STATUS_NOTE, STORED_STATUS_NOTE, hasStatuses, isEstimatedSplit, splitBasis, statusShares } from "@/lib/outbound-status";
import { read } from "@/lib/server-read";
import { type TracesQuery, depName, scopeParams, shareText, tracesHref } from "@/lib/traces";
import { scopeText } from "@/lib/traffic";
import { EstimateMark } from "./estimate-mark";
import "./outbound-status.css";

/**
 * The open outbound HTTP dependency's stored calls by the status the remote answered with (ADR
 * 0012, P6.3). A server component that makes its own read, so mounting it is one line. A request's
 * dependency summary counts calls and failures but not their status, so this comes from stored
 * spans, each weighed by the calls it stands for (ADR 0018): shares of the estimated calls, said
 * to be an estimate (with its reliability marker) unless every stored call stands for itself.
 * Never an exact rate. Draws nothing for a
 * dependency that is not outbound HTTP, when the read fails, or when no stored call has a status.
 */
export async function OutboundStatus({ project, query: q, open }: { project: string; query: TracesQuery; open: Pick<DependencyRow, "kind" | "system" | "target" | "operation"> }) {
  if (open.kind !== "http") return null;
  const { kind: _kind, ...dep } = depFilter(open);
  const got = await read(tracesHref(project, q), (o) => identity().dependencyStatusCodes(project, { ...scopeParams(q), ...dep }, o));
  if (got === null || got === 404 || !hasStatuses(got)) return null;
  const parts = statusShares(got);
  const estimated = isEstimatedSplit(got);
  const basis = splitBasis(got);
  const of = estimated ? "of estimated" : "of stored";
  return (
    <section className="tr-sec" aria-label="Status of stored calls">
      <div className="tr-sec__head">
        <h2>
          Status of {estimated ? "calls" : "stored calls"} of <code>{depName(open)}</code>
        </h2>
        <span className="tr-sec__meta">
          {basis} in {scopeText(q)}, {estimated ? `about ${formatEstimate(got.estimated_calls)} calls` : "from kept traces, not every call"}
          <EstimateMark estimate={got} />
        </span>
      </div>
      <div className="os-bar" role="img" aria-label={`${basis}: ${parts.map((p) => `${formatCount(p.calls)} ${p.label}`).join(", ")}`}>
        {parts.map((p) => (
          <span key={p.key} className={p.className} style={{ width: `${p.share * 100}%` }} />
        ))}
      </div>
      <ul className="os-legend">
        {parts.map((p) => (
          <li key={p.key} title={p.key === "no_status" ? "No response arrived (a refused connection, a timeout), or the SDK reported no status" : undefined}>
            <i className={p.className} aria-hidden="true" />
            {p.label} <span>{formatCount(p.calls)}</span> <span className="tr-muted">({shareText(p.share)} {of})</span>
          </li>
        ))}
      </ul>
      {got.codes.length ? (
        <p className="os-codes">
          Most frequent:{" "}
          {got.codes.map((c, i) => (
            <span key={c.status_code}>
              {i ? ", " : ""}
              <code>{c.status_code}</code> × {formatCount(c.calls)}
            </span>
          ))}
        </p>
      ) : null}
      <p className="tr-fnote">{estimated ? ESTIMATED_STATUS_NOTE : STORED_STATUS_NOTE}</p>
    </section>
  );
}
