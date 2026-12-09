import { formatCount } from "@/lib/first-data";
import type { RumVitalStat, RumVitals } from "@/lib/identity";
import { RUM_RANGES, RUM_RANGE_LABEL, RUM_RATING_LABEL, RUM_VITALS, type RumQuery, type RumVitalKey, formatVital, rumHref, vitalHint } from "@/lib/rum";
import { ErrorState } from "../states";
import { StreamChoice, StreamHead, StreamSegments } from "../stream/stream";
import "./rum.css";

/**
 * `/project/<project>/rum`: the browser app's web vitals (ADR 0019), one row per view (route
 * template), most page views first. Each vital is the 75th percentile of the view's page views,
 * marked good, needs improvement or poor against the Web Vitals thresholds. Environment and range
 * beside the title; state is in the URL.
 */
export function RumVitalsView({ project, query: q, vitals, environments }: { project: string; query: RumQuery; vitals: RumVitals | null; environments: readonly string[] }) {
  return (
    <div className="page st">
      <StreamHead
        title="Web vitals"
        count={vitals?.views.length}
        actions={
          <>
            {environments.length > 0 ? <StreamChoice label="Environment" options={[{ key: "", text: "All", href: rumHref(project, q, { env: "" }), current: q.env === "" }, ...environments.map((e) => ({ key: e, text: e, href: rumHref(project, q, { env: e }), current: q.env === e }))]} /> : null}
            <StreamSegments label="Range" options={RUM_RANGES.map((r) => ({ key: r, text: r, href: rumHref(project, q, { range: r }), current: q.range === r }))} />
          </>
        }
      />
      {vitals === null ? (
        <div className="st-body">
          <ErrorState text="Web vitals couldn’t be loaded just now." href={rumHref(project, q)} />
        </div>
      ) : vitals.views.length === 0 ? (
        <p className="st-empty">No page views in the last {RUM_RANGE_LABEL[q.range]}. The browser SDK reports the pages people open and their web vitals; they show up here per view.</p>
      ) : (
        <div className="st-wrap">
          <table className="st-table rm-table">
            <caption className="rm-caption">
              What people saw in the last {RUM_RANGE_LABEL[q.range]}, per view. Each vital is the 75th percentile of the view’s page views.
              <span className="rm-legend">
                {(["good", "needs_improvement", "poor"] as const).map((r) => (
                  <span key={r} className="rm-legend__item">
                    <i className={`rm-dot rm-dot--${r}`} aria-hidden="true" />
                    {RUM_RATING_LABEL[r]}
                  </span>
                ))}
              </span>
            </caption>
            <thead>
              <tr>
                <th scope="col">View</th>
                <th scope="col" className="st-num">
                  Page views
                </th>
                {RUM_VITALS.map((v) => (
                  <th key={v.key} scope="col" className="st-num">
                    <abbr title={v.name}>{v.label}</abbr>
                  </th>
                ))}
                <th scope="col" className="st-num">
                  Errors
                </th>
              </tr>
            </thead>
            <tbody>
              {vitals.views.map((v) => (
                <tr key={v.view_name}>
                  <th scope="row">
                    <code className="rm-view">{v.view_name || "(no name)"}</code>
                    <span className="inl-sub">
                      {formatCount(v.sessions)} {v.sessions === 1 ? "session" : "sessions"}
                    </span>
                  </th>
                  <td className="st-num">{formatCount(v.views)}</td>
                  {RUM_VITALS.map((c) => (
                    <VitalCell key={c.key} vital={c.key} stat={v[c.key]} />
                  ))}
                  <td className="st-num">{v.errors > 0 ? <span className="rm-errors">{formatCount(v.errors)}</span> : <span className="st-quiet">0</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {vitals.more ? <p className="rm-more">More views match than are listed. Narrow the environment or the time range to reach them.</p> : null}
        </div>
      )}
    </div>
  );
}

/** One vital of one view: its 75th percentile with the rating as a dot; a dash when no page view reported it. */
function VitalCell({ vital, stat }: { vital: RumVitalKey; stat: RumVitalStat | undefined }) {
  if (!stat) {
    return (
      <td className="st-num">
        <span className="st-quiet" title="No page view reported it">
          –
        </span>
      </td>
    );
  }
  return (
    <td className="st-num">
      <span className="rm-vital" title={vitalHint(stat.rating, stat.samples)}>
        <i className={`rm-dot rm-dot--${stat.rating}`} aria-hidden="true" />
        {formatVital(vital, stat.p75)}
        <span className="st-sr-text"> {RUM_RATING_LABEL[stat.rating]}</span>
      </span>
    </td>
  );
}
