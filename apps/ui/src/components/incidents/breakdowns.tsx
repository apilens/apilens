import { formatCount } from "@/lib/consumers";
import { formatPercent } from "@/lib/format";
import type { IncidentBreakdowns } from "@/lib/identity";
import { DIMENSION_LABEL } from "@/lib/incidents";
import { serverCausedLabel } from "@/lib/issues";
import { BreakdownServerCaused } from "./breakdown-actions";

const pct = (share: number) => formatPercent(share, { digits: 0 });

/**
 * What changed: for each dimension the values ranked by their share of the failures against their
 * share of Baseline traffic. A value over-represented among the failures is tagged "Over-represented";
 * when failures follow the traffic nothing is. A response message offers Confirm and Reject
 * server-caused to people who can respond. `breakdowns` is null when the API could not answer.
 */
export function BreakdownsSection({ project, breakdowns }: { project: string; breakdowns: IncidentBreakdowns | null }) {
  if (breakdowns === null) {
    return (
      <>
        <h2>Breakdowns</h2>
        <p className="inc-note">We couldn’t load the breakdowns just now.</p>
      </>
    );
  }
  const dimensions = (breakdowns.dimensions ?? []).filter((d) => (d.values ?? []).length > 0);
  if (!breakdowns.computed || dimensions.length === 0) {
    return (
      <>
        <h2>Breakdowns</h2>
        <p className="inc-note">{breakdowns.computed ? "No failed or degraded responses to break down." : "Breakdowns appear a few minutes after the incident opens and refresh every 5 minutes while it is open."}</p>
      </>
    );
  }
  return (
    <>
      <h2>Breakdowns</h2>
      {dimensions.map((d) => (
        <div key={d.dimension} className="tr-tablewrap">
          <table className="tr-table" aria-label={`${DIMENSION_LABEL[d.dimension]} breakdown`}>
            <thead>
              <tr>
                <th scope="col">{DIMENSION_LABEL[d.dimension]}</th>
                <th scope="col" className="tr-num">
                  Failures
                </th>
                <th scope="col" className="tr-num">
                  Share of failures
                </th>
                <th scope="col" className="tr-num">
                  Share of traffic
                </th>
              </tr>
            </thead>
            <tbody>
              {(d.values ?? []).map((v) => (
                <tr key={v.value} className={`tr-row${v.highlighted ? " inc-bd--hot" : ""}`}>
                  <td data-label={DIMENSION_LABEL[d.dimension]}>
                    {v.label}
                    {v.highlighted ? <span className="inc-bd__tag">Over-represented</span> : null}
                    {v.server_caused ? <span className="inc-ref"> {serverCausedLabel(v.server_caused)}</span> : null}
                    {d.dimension === "message" ? <BreakdownServerCaused project={project} value={v} /> : null}
                  </td>
                  <td className="tr-num" data-label="Failures">
                    {formatCount(v.failures)}
                  </td>
                  <td className="tr-num" data-label="Share of failures">
                    {pct(v.failure_share)}
                  </td>
                  <td className="tr-num" data-label="Share of traffic">
                    {pct(v.traffic_share)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}
