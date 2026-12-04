import { keysPath } from "@/lib/api-keys";
import { formatPercent, ratio } from "@/lib/format";
import { APPS_PAGE, inactiveApps, newApps, originText, rejectionFixes, rejectionHeadline, rejectionLine, rejectionRows } from "@/lib/app-manage";
import {
  APPS_LOAD_FAILED,
  HEALTH_LABEL,
  REPORTING_HINT,
  REPORTING_LABEL,
  appHref,
  appIncidentsHref,
  appsHref,
  attentionText,
  formatLastSeen,
  reportingTone,
  sdkUpdate,
  sdkVersions,
} from "@/lib/apps";
import {
  type AppRow,
  type AppsQuery,
  type AppsSort,
  type Change,
  appsListHref,
  attentionOf,
  formatApdex,
  pointChange,
  relativeChange,
  sortHref,
} from "@/lib/apps-list";
import { RANGE_LABEL, formatCount, formatPerMinute } from "@/lib/consumers";
import type { AppRejections, ManagedApp } from "@/lib/identity";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { TRAFFIC_RANGES, formatLatency } from "@/lib/traffic";
import { ScopeSelect } from "./scope-select";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import { PageToolbar } from "../page-toolbar";
import { Pagination } from "../pagination/pagination";
import { Sparkline } from "../traffic/charts";
import { AppHealthLine, HealthIncidentsLink } from "./app-health";
import { AppActionsMenu, AppManager, AppsReadOnly, ArchivedApps, NewAppsNotice } from "./app-manage";
import { AppsSearch } from "./apps-search";
import "../traffic/traffic.css";
import "./apps.css";

export interface AppsViewProps {
  project: string;
  projectName: string;
  query: AppsQuery;
  /** The environments to pick from. */
  environments: readonly string[];
  /** Every app matching the search, sorted (all pages); null when the apps could not be read. */
  rows: AppRow[] | null;
  /** The rows of the page shown. */
  shown: AppRow[];
  /** Every active app before the search, for the header's attention sentence. */
  all: AppRow[];
  /** The project's apps in every state, or null when that list could not be read. */
  managed: ManagedApp[] | null;
  /** Records the ingest edge rejected for app names, or null when they could not be read. */
  rejections: AppRejections | null;
  params: SearchParams;
  now: number;
  /** The zone days are shown in. */
  tz: string;
}

/**
 * `/project/<project>/apps` (#591). Every active app of the project from one read, searched, sorted
 * and paged across all of them (worst first by default: failing, degraded, not reporting, then the
 * busiest), as a table or as cards. Per app: requests per minute with a sparkline, error rate (4xx
 * and 5xx), p95 and Apdex over the range, each against the window before; whether its SDKs report,
 * per environment; the SDK version; and the actions menu (rename, merge, archive) for readers with
 * `capture.manage`. Above: new apps an SDK created and records rejected for app names. Below:
 * archived, merged and deleted apps, collapsed.
 */
export function AppsView({ project, projectName, query: q, environments, rows, shown, all, managed, rejections, params, now, tz }: AppsViewProps) {
  const attention = attentionText(all.map(attentionOf));
  const fresh = newApps(managed ?? []);
  const archived = inactiveApps(managed ?? []);
  const per = params.per ? parsePage(params, APPS_PAGE).per : undefined;
  const byId = new Map((managed ?? []).map((m) => [m.id, m]));
  const envs = q.env && !environments.includes(q.env) ? [...environments, q.env] : environments;
  const range = RANGE_LABEL[q.range];
  return (
    <div className="page ap">
      <PageHeader
        project={project}
        projectName={projectName}
        title="Apps"
        lead={
          <>
            The services reporting to this project: traffic, health and SDK status. An app appears on its own the first time an SDK sends data with its name.
            {attention ? ` ${attention}` : ""}
          </>
        }
      />

      <PageToolbar
        range={
          <nav className="tr-seg" aria-label="Time range">
            {TRAFFIC_RANGES.map((r) => (
              <a key={r} href={appsListHref(project, q, { range: r }, per)} aria-current={q.range === r ? "page" : undefined} title={`Last ${RANGE_LABEL[r]}`}>
                {r}
              </a>
            ))}
          </nav>
        }
        scope={
          envs.length > 0 ? (
            <ScopeSelect
              label="Environment"
              value={q.env}
              options={[
                { value: "", label: "All environments", href: appsListHref(project, q, { env: "" }, per) },
                ...envs.map((e) => ({ value: e, label: e, href: appsListHref(project, q, { env: e }, per) })),
              ]}
            />
          ) : null
        }
        filters={<AppsSearch pathname={appsHref(project)} params={params} />}
        secondary={
          <nav className="tr-seg" aria-label="Layout">
            <a href={appsListHref(project, q, { view: "table" }, per)} aria-current={q.view === "table" ? "page" : undefined}>
              Table
            </a>
            <a href={appsListHref(project, q, { view: "cards" }, per)} aria-current={q.view === "cards" ? "page" : undefined}>
              Cards
            </a>
          </nav>
        }
      />

      <AppManager project={project} apps={managed ?? []}>
        {managed && managed.length > 0 ? <AppsReadOnly /> : null}
        {rejections ? <RejectionsNotice project={project} rejections={rejections} now={now} /> : null}
        <NewAppsNotice apps={fresh} now={now} />

        {rows === null ? (
          <div className="ap-notice ap-notice--error" role="alert">
            <ObIcon name="info" />
            <p>
              {APPS_LOAD_FAILED}{" "}
              <a className="cp-link" href={appsListHref(project, q, {}, per)}>
                Try again
              </a>
            </p>
          </div>
        ) : all.length === 0 ? (
          <div className="ap-notice ap-empty" role="status">
            <ObIcon name="info" />
            <div>
              <p>
                <b>No apps yet.</b> An app appears here when an SDK sends its first request with an app name (<code>app_id</code> in the SDK config, or{" "}
                <code>APILENS_APP_ID</code>). Data without a name goes to the project’s default app.
              </p>
              <p>
                <a className="cp-link" href={keysPath(project)}>
                  Get an ingest key
                </a>
              </p>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <p className="ap-notice" role="status">
            No apps match “{q.q}”.{" "}
            <a className="cp-link" href={appsListHref(project, q, { q: "" }, per)}>
              Clear the search
            </a>
          </p>
        ) : (
          <>
            {q.view === "table" ? (
              <AppsTable project={project} query={q} rows={shown} managed={byId} per={per} now={now} />
            ) : (
              <ul className="ap-grid" id="ap-list" aria-label="Apps">
                {shown.map((r) => (
                  <AppCard key={r.app.app_id} project={project} row={r} managed={byId.get(r.app.app_id) ?? null} query={q} now={now} tz={tz} />
                ))}
              </ul>
            )}
            <Pagination pathname={appsHref(project)} params={params} total={rows.length} {...APPS_PAGE} label="App pages" />
            <p className="ap-muted ap-range">
              Over the last {range}
              {q.env ? ` in ${q.env}` : ""}; arrows compare with the {range} before.
            </p>
          </>
        )}

        <ArchivedApps apps={archived} now={now} />
      </AppManager>
    </div>
  );
}

/** A change against the window before, with its direction in words for screen readers. */
function Delta({ change, what }: { change: Change | null; what: string }) {
  if (!change) return null;
  return (
    <span className={`ap-delta${change.bad ? " is-bad" : ""}`} title={`${what} ${change.dir} ${change.text} on the window before`}>
      <span aria-hidden="true">{change.dir === "up" ? "↑" : "↓"}</span>
      <span className="tr-vh">{change.dir === "up" ? "up " : "down "}</span>
      {change.text}
    </span>
  );
}

const COLUMNS: { sort: AppsSort | null; label: string; num?: boolean }[] = [
  { sort: "name", label: "App" },
  { sort: "seen", label: "SDK status" },
  { sort: "requests", label: "Requests/min", num: true },
  { sort: "errors", label: "Errors", num: true },
  { sort: "p95", label: "p95", num: true },
  { sort: "apdex", label: "Apdex", num: true },
  { sort: null, label: "SDK" },
];

function AppsTable({ project, query: q, rows, managed, per, now }: { project: string; query: AppsQuery; rows: AppRow[]; managed: Map<string, ManagedApp>; per?: number; now: number }) {
  return (
    <div className="ap-tablewrap">
      <table className="tr-table ap-table" id="ap-list" aria-label="Apps">
        <thead>
          <tr>
            {COLUMNS.map((c) => {
              const on = c.sort !== null && q.sort === c.sort;
              return (
                <th key={c.label} scope="col" className={c.num ? "tr-num" : undefined} aria-sort={on ? (q.dir === "asc" ? "ascending" : "descending") : undefined}>
                  {c.sort ? (
                    <a className={`ap-sort${on ? " is-on" : ""}`} href={sortHref(project, q, c.sort, per)}>
                      {c.label}
                      <span aria-hidden="true" className="ap-sort__arrow">
                        {on ? (q.dir === "asc" ? "↑" : "↓") : "↕"}
                      </span>
                    </a>
                  ) : (
                    c.label
                  )}
                </th>
              );
            })}
            <th scope="col">
              <span className="tr-vh">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <AppTableRow key={r.app.app_id} project={project} row={r} managed={managed.get(r.app.app_id) ?? null} query={q} now={now} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AppTableRow({ project, row: { app, health, reporting, incidentSet }, managed, query: q, now }: { project: string; row: AppRow; managed: ManagedApp | null; query: AppsQuery; now: number }) {
  const prev = app.previous;
  const points = app.points ?? [];
  const envs = app.reporting?.environments ?? [];
  const sdks = app.reporting?.sdks ?? [];
  const idle = app.requests <= 0;
  return (
    <tr className="tr-row ap-row">
      <td className="ap-row__app">
        <a className="ap-row__link" href={appHref(project, app.slug)}>
          {app.name}
        </a>
        <span className="ap-row__sub">
          {app.slug !== app.name ? <code>{app.slug}</code> : null}
          {managed?.is_default ? (
            <span className="ap-tag" title="Receives data that names no app.">
              Default
            </span>
          ) : null}
          {managed?.new ? <span className="ap-tag ap-tag--new">New</span> : null}
          <span className={`ap-health ap-health--${health}`}>
            <span className="ap-dot" aria-hidden="true" />
            {HEALTH_LABEL[health]}
          </span>
          {incidentSet ? <HealthIncidentsLink href={appIncidentsHref(project, app.app_id)} /> : null}
        </span>
      </td>
      <td className="ap-row__status" data-label="SDK status">
        {reporting ? (
          <span className={`ap-pill ap-pill--${reportingTone(reporting)}`} title={`${REPORTING_HINT[reporting]} ${formatLastSeen(app.reporting?.last_seen_at ?? null, now)}.`}>
            <span className="ap-dot" aria-hidden="true" />
            {REPORTING_LABEL[reporting]}
          </span>
        ) : (
          <span className="ap-muted">Unknown</span>
        )}
        {envs.length > 0 ? (
          <ul className="ap-envdots" aria-label="Environments">
            {envs.map((e) => (
              <li key={e.environment} className={`ap-pill--${reportingTone(e.status)}`} title={`${e.environment}: ${REPORTING_LABEL[e.status]}`}>
                <span className="ap-dot" aria-hidden="true" />
                {e.environment}
              </li>
            ))}
          </ul>
        ) : null}
      </td>
      <td className="tr-num" data-label="Requests/min">
        <span className="ap-row__traffic">
          {!idle ? (
            <Sparkline values={points.map((p) => p.requests)} hover={{ label: "Requests", range: q.range, points: points.map((p) => ({ ts: p.ts, text: formatCount(p.requests) })) }} />
          ) : null}
          <span className="ap-row__num">
            {formatPerMinute(app.requests_per_minute)}
            <Delta change={relativeChange(app.requests, prev?.requests, null)} what="Requests" />
          </span>
        </span>
      </td>
      <td className="tr-num" data-label="Errors">
        {idle ? (
          <span className="ap-muted">—</span>
        ) : (
          <>
            <span className="ap-row__num">
              {formatPercent(app.error_rate)}
              <Delta change={pointChange(app.error_rate, prev?.error_rate)} what="Error rate" />
            </span>
            <span className="ap-row__sub ap-row__sub--num">
              {formatCount(app.client_errors)} 4xx · {formatCount(app.server_errors)} 5xx
            </span>
          </>
        )}
      </td>
      <td className="tr-num" data-label="p95">
        {idle ? (
          <span className="ap-muted">—</span>
        ) : (
          <span className="ap-row__num">
            {formatLatency(app.p95_ms)}
            <Delta change={relativeChange(app.p95_ms, prev?.p95_ms, true)} what="p95" />
          </span>
        )}
      </td>
      <td className="tr-num" data-label="Apdex">{formatApdex(app.apdex)}</td>
      <td data-label="SDK">
        {sdks.length === 0 ? <span className="ap-muted">—</span> : null}
        {sdks.map((s) => {
          const update = sdkUpdate(s);
          return (
            <span key={s.name} className="ap-sdk">
              <code>{sdkVersions(s)}</code>
              {update ? (
                <span className="ap-update" title={update}>
                  Update
                </span>
              ) : null}
            </span>
          );
        })}
      </td>
      <td className="ap-row__tools">{managed ? <AppActionsMenu app={managed} /> : null}</td>
    </tr>
  );
}

function AppCard({ project, row: { app, health, reporting, incidentSet }, managed, query: q, now, tz }: { project: string; row: AppRow; managed: ManagedApp | null; query: AppsQuery; now: number; tz: string }) {
  const sdks = app.reporting?.sdks ?? [];
  const series = app.points ?? [];
  return (
    <li className="ap-card" aria-labelledby={`ap-${app.app_id}`}>
      <div className="ap-card__head">
        <h2 id={`ap-${app.app_id}`}>
          <a className="ap-card__link" href={appHref(project, app.slug)}>
            {app.name}
          </a>
        </h2>
        <div className="ap-card__tools">
          {reporting ? (
            <span className={`ap-pill ap-pill--${reportingTone(reporting)}`} title={REPORTING_HINT[reporting]}>
              <span className="ap-dot" aria-hidden="true" />
              {REPORTING_LABEL[reporting]}
            </span>
          ) : null}
          {managed ? <AppActionsMenu app={managed} /> : null}
        </div>
      </div>
      {app.slug !== app.name ? <code className="ap-slug">{app.slug}</code> : null}
      {managed ? (
        <p className="ap-origin">
          {managed.is_default ? (
            <span className="ap-tag" title="Receives data that names no app.">
              Default app
            </span>
          ) : null}
          {managed.new ? <span className="ap-tag ap-tag--new">New</span> : null}
          <span>{originText(managed, tz, now)}</span>
        </p>
      ) : null}

      <dl className="ap-metrics">
        <div>
          <dt>Requests/min</dt>
          <dd>{formatPerMinute(app.requests_per_minute)}</dd>
        </div>
        <div>
          <dt>5xx rate</dt>
          <dd>{formatPercent(ratio(app.server_errors, app.requests))}</dd>
        </div>
        <div>
          <dt>p95</dt>
          <dd>{app.requests > 0 ? formatLatency(app.p95_ms) : "n/a"}</dd>
        </div>
      </dl>
      {health !== "idle" ? (
        <Sparkline values={series.map((p) => p.requests)} hover={{ label: "Requests", range: q.range, points: series.map((p) => ({ ts: p.ts, text: formatCount(p.requests) })) }} />
      ) : null}
      <AppHealthLine health={health} summary={app} range={RANGE_LABEL[q.range]} />
      {incidentSet ? <HealthIncidentsLink href={appIncidentsHref(project, app.app_id)} /> : null}

      <div className="ap-card__foot">
        {sdks.length === 0 ? <p className="ap-muted">No SDK reported yet</p> : null}
        {sdks.map((s) => {
          const update = sdkUpdate(s);
          return (
            <p key={s.name} className="ap-sdk">
              <code>{sdkVersions(s)}</code>
              {update ? <span className="ap-update">{update}</span> : null}
            </p>
          );
        })}
        {app.reporting ? <p className="ap-muted">{formatLastSeen(app.reporting.last_seen_at, now)}</p> : null}
      </div>
    </li>
  );
}

/** Records the ingest edge rejected for app names in the last days, per app and reason, with what to do. */
function RejectionsNotice({ project, rejections, now }: { project: string; rejections: AppRejections; now: number }) {
  const rows = rejectionRows(rejections.rejections);
  if (!rejections.available || rows.length === 0) return null;
  const fixes = rejectionFixes(rows);
  return (
    <section className="ap-notice ap-notice--warn" aria-labelledby="ap-rej-title">
      <ObIcon name="info" />
      <div className="ap-notice__body">
        <h2 id="ap-rej-title">Some data was rejected</h2>
        <p>{rejectionHeadline(rows, rejections.days)} The SDKs named apps this project couldn’t accept:</p>
        <ul className="ap-rejlist">
          {rows.map((r) => (
            <li key={`${r.app} ${r.reason}`}>{rejectionLine(r, now)}</li>
          ))}
        </ul>
        <p className="ap-fix-h">What to do</p>
        <ul className="ap-rejlist">
          {fixes.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
        <p>
          <a className="cp-link" href={keysPath(project)}>
            Open API keys
          </a>
        </p>
      </div>
    </section>
  );
}
