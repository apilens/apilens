import { formatCount } from "@/lib/consumers";
import { depFilter } from "@/lib/dependencies";
import { type DependencyRow, identity } from "@/lib/identity";
import { STORED_STATUS_NOTE, hasStatuses, statusShares } from "@/lib/outbound-status";
import { read } from "@/lib/server-read";
import { type TracesQuery, depName, scopeParams, shareText, tracesHref } from "@/lib/traces";
import { scopeText } from "@/lib/traffic";
import "./outbound-status.css";

/**
 * The open outbound HTTP dependency's stored calls by the status the remote answered with (ADR
 * 0012, P6.3). A server component that makes its own read, so mounting it is one line. A request's
 * dependency summary counts calls and failures but not their status, so this comes from stored
 * spans: a split of the calls that were kept, labelled as such, never a rate. Draws nothing for a
 * dependency that is not outbound HTTP, when the read fails, or when no stored call has a status.
 */
export async function OutboundStatus({ project, query: q, open }: { project: string; query: TracesQuery; open: Pick<DependencyRow, "kind" | "system" | "target" | "operation"> }) {
  if (open.kind !== "http") return null;
  const { kind: _kind, ...dep } = depFilter(open);
  const got = await read(tracesHref(project, q), (o) => identity().dependencyStatusCodes(project, { ...scopeParams(q), ...dep }, o));
  if (got === null || got === 404 || !hasStatuses(got)) return null;
  const parts = statusShares(got);
  const stored = `${formatCount(got.stored_calls)} stored ${got.stored_calls === 1 ? "call" : "calls"}`;
  return (
    <section className="tr-sec" aria-label="Status of stored calls">
      <div className="tr-sec__head">
        <h2>
          Status of stored calls of <code>{depName(open)}</code>
        </h2>
        <span className="tr-sec__meta">
          {stored} in {scopeText(q)}, from kept traces, not every call
        </span>
      </div>
      <div className="os-bar" role="img" aria-label={`${stored}: ${parts.map((p) => `${formatCount(p.calls)} ${p.label}`).join(", ")}`}>
        {parts.map((p) => (
          <span key={p.key} className={p.className} style={{ width: `${p.share * 100}%` }} />
        ))}
      </div>
      <ul className="os-legend">
        {parts.map((p) => (
          <li key={p.key} title={p.key === "no_status" ? "No response arrived (a refused connection, a timeout), or the SDK reported no status" : undefined}>
            <i className={p.className} aria-hidden="true" />
            {p.label} <span>{formatCount(p.calls)}</span> <span className="tr-muted">({shareText(p.share)} of stored)</span>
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
      <p className="tr-fnote">{STORED_STATUS_NOTE}</p>
    </section>
  );
}
