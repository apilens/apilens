import Link from "next/link";
import { APPS_LOAD_FAILED, type AppRow, type AppState, type AppsFacets, type AppsLayout, type AppsQuery, appsHref, attentionText, filterRows, stateNumber, stateShort, stateText } from "@/lib/apps";
import { formatPerMinute } from "@/lib/consumers";
import { formatPercent, ratio } from "@/lib/format";
import type { AppTraffic } from "@/lib/identity";
import { connectPath } from "@/lib/landing";
import { formatLatency } from "@/lib/traffic";
import { SettingsCard } from "../settings/settings";
import { EmptyState, ErrorState } from "../states";
import { AppsHeader, AppsLayoutSwitch } from "./scope";
import "./apps.css";

/**
 * `/project/<project>/apps`: which apps need attention. Every app, worst first, as a list or as
 * cards: its state and why, then requests per minute, 5xx rate and p95 over the picked range.
 */
export function AppsView({ project, query: q, layout, rows: all, facets, envCounts }: { project: string; query: AppsQuery; layout: AppsLayout; /** Null when the apps could not be read. */ rows: AppRow[] | null; /** Null without apps. */ facets: AppsFacets | null; envCounts: { value: string; label: string; count: number }[] | null }) {
  const some = all !== null && all.length > 0;
  const rows = all && filterRows(all, q);
  const filtered = q.state.length + q.sdk.length + (q.metrics ?? []).length > 0;
  return (
    <div className="page st ap">
      <AppsHeader
        project={project}
        query={q}
        envCounts={envCounts}
        title="Apps"
        facets={facets}
        summary={some ? (filtered ? `${rows?.length} of ${all.length} apps` : attentionText(all)) : undefined}
        actions={
          <>
            {some ? <AppsLayoutSwitch layout={layout} /> : null}
            <Link className="ah-btn ah-btn--primary ah-btn--sm ex-tbtn" href={connectPath(project)}>
              Connect an app
            </Link>
          </>
        }
      />
      {rows === null ? (
        <ErrorState text={APPS_LOAD_FAILED} href={appsHref(project, q)} />
      ) : !some ? (
        <EmptyState>No apps yet. Connect one and it shows up here with its first request.</EmptyState>
      ) : rows.length === 0 ? (
        <EmptyState>
          No apps match these filters. <Link className="cp-link" href={appsHref(project, { ...q, state: [], sdk: [], metrics: [] })}>Reset filters</Link>
        </EmptyState>
      ) : layout === "cards" ? (
        <ul className="ap-grid" aria-label="Apps">
          {rows.map(({ app, state }) => (
            <li key={app.app_id} className="st-card ap-card ap-hit">
              <div className="ap-card__top">
                <h2 title={app.name}>
                  <Link className="ap-link" href={appsHref(project, q, app.slug)}>
                    {app.name}
                  </Link>
                </h2>
                <StateLine state={state} text={stateShort(state)} />
              </div>
              <dl>
                {NUMBERS.map((n) => (
                  <div key={n.label}>
                    <dt>{n.label}</dt>
                    <dd className={n.label === stateNumber(state) ? `ap-num--${state.tone}` : undefined}>{n.of(app)}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <SettingsCard>
          <div className="st-table-wrap">
            <table className="st-table ap-table" aria-label="Apps">
              <thead>
                <tr>
                  <th scope="col">App</th>
                  {NUMBERS.map((n) => (
                    <th key={n.label} scope="col" className="tbl-num">
                      {n.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ app, state }) => (
                  <tr key={app.app_id} className="ap-hit">
                    <th scope="row">
                      <Link className="ap-link" href={appsHref(project, q, app.slug)}>
                        {app.name}
                      </Link>
                      <StateLine state={state} />
                    </th>
                    {NUMBERS.map((n) => (
                      <td key={n.label} className="tbl-num" data-label={n.label}>
                        {n.of(app)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SettingsCard>
      )}
    </div>
  );
}

/** The same three numbers in both layouts; an app without requests has no rate and no p95. */
const NUMBERS: readonly { label: string; of: (a: AppTraffic) => string }[] = [
  { label: "Requests/min", of: (a) => formatPerMinute(a.requests_per_minute) },
  { label: "5xx rate", of: (a) => (a.requests > 0 ? formatPercent(ratio(a.server_errors, a.requests)) : "–") },
  { label: "p95", of: (a) => (a.requests > 0 ? formatLatency(a.p95_ms) : "–") },
];

function StateLine({ state, text = stateText(state) }: { state: AppState; text?: string }) {
  return (
    <span className={`ap-state ap-state--${state.tone}`}>
      <span className="ap-dot" aria-hidden="true" />
      <span className="ap-state__t">{text}</span>
    </span>
  );
}
