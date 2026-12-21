import { formatCount, formatPerMinute } from "@/lib/consumers";
import { bucketHrefs, exploreHrefFor } from "@/lib/explore";
import { endpointTracesHref } from "@/lib/traces";
import { formatPercent, ratio } from "@/lib/format";
import { type LogCounts, countOf, endpointCountKey, warningLogsHref } from "@/lib/log-counts";
import type { ReactNode } from "react";
import type { EndpointTraffic, NamedApp, TrafficPoint, TrafficSummary } from "@/lib/identity";
import { formatSpan } from "@/lib/alerts";
import {
  ENDPOINTS_LIMIT,
  ENDPOINTS_LOAD_FAILED,
  TIMESERIES_LOAD_FAILED,
  TRAFFIC_LOAD_FAILED,
  TRAFFIC_RANGES,
  type EndpointSort,
  type EndpointSortKey,
  type TrafficState,
  apdexRating,
  appName,
  declaredLabel,
  appOptions,
  ariaSort,
  endpointHref,
  formatApdex,
  formatLatency,
  nextEndpointSort,
  parseEndpointSort,
  scopeText,
  sortEndpoints,
  splitDeclared,
  trafficHref,
  TRAFFIC_HIDDEN_COLUMNS,
} from "@/lib/traffic";
import { type SearchParams, hrefWithoutPage, parsePage, slicePage } from "@/lib/pagination";
import { ObIcon } from "../onboarding/ob";
import { WarningCount } from "../logs/warning-count";
import { Pagination } from "../pagination/pagination";
import { TrafficTimeline } from "./timeline";
import type { LinkedMarker } from "../releases/release-charts";
import { meetsMetrics, metricText } from "@/lib/traffic-metrics";
import { LiveNumber } from "./live";
import { TrafficToolbar } from "./toolbar";
import "./traffic.css";
import { ErrorState } from "../states";

type FacetValue = { value: string; label: string; count: number };

/** Time spent in words: as a latency under a minute, else `52 min`, `1 h 43 min`. */
const spentText = (ms: number) => (ms >= 60_000 ? formatSpan(ms / 1000) : formatLatency(ms));


/**
 * `/project/<project>/traffic` (#592): how the API is doing, summary first. One header row (the
 * title, range, environment, app and Live), the KPI strip (requests, throughput, error rate, p95,
 * Apdex, each against the previous period), one chart (requests by status or response time,
 * `?chart=`), the top endpoints, consumers and status codes (each row opens its requests in
 * Explore), then the endpoints table. Spacing follows three gaps only: 32px between sections,
 * 12px under a section's header, 16px between items. The scope is in the URL, so every view is a
 * link, and the page reads itself again while live. Each read is null when the API could not
 * answer it.
 */
export function TrafficView({
  project,
  projectName,
  environments,
  query: q,
  summary,
  points,
  endpoints,
  apps = null,
  consumers = null,
  statuses = null,
  methods = null,
  appCounts = null,
  logCounts,
  audience = null,
  params = {},
  markers = [],
}: {
  project: string;
  projectName: string;
  environments: readonly string[];
  query: TrafficState;
  summary: TrafficSummary | null;
  points: TrafficPoint[] | null;
  endpoints: EndpointTraffic[] | null;
  /** The project's apps, for the App column and filter; null when unread. */
  apps?: NamedApp[] | null;
  /** The busiest consumers and the status codes under the page's scope (request facets). */
  consumers?: FacetValue[] | null;
  statuses?: FacetValue[] | null;
  /** Requests per method and per app under the page's scope (request facets), for the mix. */
  methods?: FacetValue[] | null;
  appCounts?: FacetValue[] | null;
  /** WARNING-and-above Application logs per endpoint (keyed by `endpointCountKey`): undefined while the Logs section is off, null when unread. */
  logCounts?: LogCounts | null;
  /** Unique consumers of the range and environment (new vs returning) and their requests; null when unread. */
  audience?: Audience | null;
  /** The page's search params as read, for the endpoints table's `?page=&per=` and `?chart=`. */
  params?: SearchParams;
  /** Where each release arrived in the range (ADR 0026), flagged on the chart. */
  markers?: readonly LinkedMarker[];
}) {
  // Every endpoint the API listed, paged here; the range and environment links leave `page` out,
  // so they start again at page 1, and a page past the end (the list shrank while live) clamps.
  // Sorted by the column in `?sort=&dir=` (#1001) before paging, so a page is a slice of the order.
  // The routes an app declared without traffic (`discovered_only`) are not rows but one collapsed
  // group under the table. Paths are narrowed by the Endpoint filter (sidebar, filter bar).
  const sort = parseEndpointSort(params);
  // The metric conditions (`?m=`, 4xx/5xx/p50/p95) keep the rows that meet them; declared routes
  // without traffic only show while none is set.
  const metrics = q.metrics ?? [];
  const split = splitDeclared(endpoints ?? []);
  const active = metrics.length ? split.active.filter((ep) => meetsMetrics(ep, metrics)) : split.active;
  const declared = metrics.length ? [] : split.declared;
  const page = slicePage(sortEndpoints(active, sort, (id) => appName(apps, id)), parsePage(params));
  const sortHref = (key: EndpointSortKey) => hrefWithoutPage(trafficHref(project, {}), params, nextEndpointSort(sort, key));
  const scope = scopeText(q, q.app ? appName(apps, q.app) : undefined);
  // The App column (#976): which app serves each row, when the rows can be of several apps.
  const appColumn = apps && apps.length > 1 && !q.app ? apps : null;
  const total = summary?.requests ?? 0;
  // A window picked on the chart filters this page (the default) or opens Explore: link templates
  // with the window's ends to fill in, keeping every other filter.
  const select = {
    page: trafficHref(project, { ...q, from: "__FROM__", to: "__TO__" }),
    explore: exploreHrefFor(project, { range: q.range, env: q.env, app: q.app, method: q.method, path: q.path, from: "__FROM__", to: "__TO__" }),
  };
  return (
    <div className="page tr" data-hide={TRAFFIC_HIDDEN_COLUMNS.join(" ")}>
      <TrafficToolbar
        project={project}
        query={q}
        environments={environments}
        apps={apps}
        methods={filterOptions(methods, endpoints, "method")}
        paths={filterOptions(null, endpoints, "path")}
        consumers={(consumers ?? []).map((c) => ({ value: c.value, label: c.label || c.value, count: c.count }))}
        statuses={statusOptions(statuses)}
      />

      {summary === null ? (
        <ErrorState text={TRAFFIC_LOAD_FAILED} href={trafficHref(project, q)} />
      ) : !(summary.requests > 0) ? (
        <div className="tr-notice" role="status">
          <ObIcon name="info" />
          <p>No requests in {scope}. Once your app reports requests through the SDK, they show up here.</p>
        </div>
      ) : (
        <>
          {points === null ? (
            <ErrorState text={TIMESERIES_LOAD_FAILED} href={trafficHref(project, q)} />
          ) : (
            <RedCharts summary={summary} points={points} select={select} audience={audience} markers={markers} />
          )}


          <section className="tr-sec tr-sec--table" aria-label="Endpoints">
            {endpoints === null ? (
              <ErrorState text={ENDPOINTS_LOAD_FAILED} href={trafficHref(project, q)} />
            ) : endpoints.length === 0 ? (
              <p className="tr-empty" role="status">
                No endpoints with requests in {scope}.
              </p>
            ) : (
              <div className="tr-tablewrap">
                {/* Only this scrolls (as Supabase's Unified Logs): the toolbar, chart and stats stay put. */}
                <div className="tr-scroll">
                {active.length === 0 ? (
                  <p className="tr-empty" role="status">
                    {metrics.length ? <>No endpoints in {scope} where {metrics.map(metricText).join(" and ")}.</> : <>No endpoints with requests in {scope}.</>}
                  </p>
                ) : (
                  <EndpointsTable project={project} q={q} endpoints={page.rows} apps={appColumn} sort={sort} sortHref={sortHref} total={total} logCounts={logCounts} />
                )}
                {declared.length > 0 ? <DeclaredRoutes project={project} q={q} routes={declared} apps={appColumn} scope={scope} open={false} /> : null}
                {endpoints.length >= ENDPOINTS_LIMIT ? <p className="tr-cap">The {formatCount(ENDPOINTS_LIMIT)} busiest endpoints are listed.</p> : null}
                </div>
                {active.length > 0 ? <Pagination pathname={trafficHref(project, {})} params={params} total={page.window.total} label="Endpoints pages" always className="tr-pg" /> : null}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

/**
 * The routes an app declared without traffic in the range (#1003), collapsed into one line under
 * the table so their zero counts never read like fast endpoints.
 */
function DeclaredRoutes({ project, q, routes, apps, scope, open }: { project: string; q: TrafficState; routes: EndpointTraffic[]; apps: NamedApp[] | null; scope: string; open: boolean }) {
  return (
    <details className="tr-declared" open={open}>
      <summary>{declaredLabel(routes.length)}</summary>
      <p className="tr-declared__lead">Your apps declared these routes, but none was called in {scope}.</p>
      <ul aria-label="Declared routes without traffic">
        {routes.map((ep) => (
          <li key={`${ep.app_id} ${ep.method} ${ep.path}`}>
            <a className="tr-declared__link" href={endpointHref(project, ep, { ...q, app: ep.app_id || q.app })}>
              <b>{ep.method.toUpperCase()}</b> <code>{ep.path}</code>
            </a>
            {apps ? <span className="tr-muted"> · {appName(apps, ep.app_id)}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}


/**
 * Rate, errors, duration: the three signals of an API's health side by side, as service
 * dashboards lay them out (Datadog's service page, Apitally's traffic), so none hides behind a
 * switch. Each card is its label with one aside, its number and a small chart without axes (the
 * tooltip reads each bucket): requests as one series (throughput now aside), errors by class
 * (4xx, 5xx), p95 (p50 and p99 aside). A drag or click on
 * any chart picks a window that filters the page (select mode).
 */
function RedCharts({
  summary: s,
  points,
  select,
  audience,
  markers,
}: {
  summary: TrafficSummary;
  points: TrafficPoint[];
  select: { page: string; explore: string };
  audience: Audience | null;
  markers: readonly LinkedMarker[];
}) {
  const errors = s.client_errors + s.server_errors;
  return (
    <section className="tr-over" aria-label="Requests, errors, response time and consumers">
      {/* First under the toolbar, edge to edge, as in Explore: the chart doesn't move between pages. */}
      <TrafficTimeline points={points} page={select.page} markers={markers} />
      <dl className="tr-strip">
        <div className="tr-strip__item">
          <dt>Requests</dt>
          <dd>
            <LiveNumber text={formatCount(s.requests)} />
            <span className="tr-strip__aside">{formatCount(s.current_per_minute ?? 0)}/min now</span>
          </dd>
        </div>
        <div className="tr-strip__item">
          <dt>Errors</dt>
          <dd>
            <LiveNumber text={formatPercent(ratio(errors, s.requests))} />
            <span className="tr-strip__aside tr-strip__split">
              <span className="tr-4xx">{formatCount(s.client_errors)} 4xx</span>
              <span className="tr-5xx">{formatCount(s.server_errors)} 5xx</span>
            </span>
          </dd>
        </div>
        <div className="tr-strip__item">
          <dt>Response time</dt>
          <dd>
            <LiveNumber text={formatLatency(s.p95_ms)} />
            <span className="tr-strip__aside">p95</span>
          </dd>
        </div>
        {audience ? (
          <div className="tr-strip__item">
            <dt title="Users the SDK identified, in this range and scope">Consumers</dt>
            <dd>
              <LiveNumber text={formatCount(audience.consumers)} />
              <span className="tr-strip__aside">
                {formatCount(audience.new)} new · {formatCount(audience.returning)} returning
              </span>
            </dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

/**
 * The filter bar's suggestions for a field: the facet's counts when there are any, else the
 * values in the endpoints list (requests summed), busiest first.
 */
function filterOptions(facet: FacetValue[] | null, endpoints: EndpointTraffic[] | null, key: "method" | "path"): { value: string; label: string; count?: number }[] {
  if (facet?.length) return facet.map((f) => ({ value: f.value.toUpperCase(), label: f.value.toUpperCase(), count: f.count }));
  const m = new Map<string, number>();
  for (const ep of endpoints ?? []) {
    const v = key === "method" ? ep.method.toUpperCase() : ep.path;
    m.set(v, (m.get(v) ?? 0) + ep.requests);
  }
  return [...m].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, label: value, count }));
}

function EndpointsTable({
  project,
  q,
  endpoints,
  apps = null,
  sort,
  sortHref,
  total,
  logCounts,
}: {
  project: string;
  q: TrafficState;
  endpoints: EndpointTraffic[];
  /** The page's requests, for each row's share bar. */
  total: number;
  /** The project's apps when the table shows the App column; null leaves it out. */
  apps?: NamedApp[] | null;
  /** The table's order (#1001) and the link each header sorts by. */
  sort: EndpointSort;
  sortHref: (key: EndpointSortKey) => string;
  /** WARNING-and-above Application logs per endpoint; undefined leaves the column out. */
  logCounts?: LogCounts | null;
}) {
  const header = (key: EndpointSortKey, label: string, num = true) => (
    <SortHeader sort={sort} col={key} href={sortHref(key)} num={num}>
      {label}
    </SortHeader>
  );
  return (
    <table className="tr-table" aria-label="Endpoints">
      <thead>
        <tr>
          {header("endpoint", "Endpoint", false)}
          {apps ? header("app", "App", false) : null}
          {header("requests", "Requests")}
          {header("client_errors", "4xx")}
          {header("server_errors", "5xx")}
          {header("p50", "p50")}
          {header("p95", "p95")}
          {header("apdex", "Apdex")}
          <th scope="col" className="tr-num" data-col="spent">
            Time spent
          </th>
          {logCounts !== undefined ? (
            <th scope="col" className="tr-num" title="Application logs at WARNING and above in the range and environment">
              Warnings
            </th>
          ) : null}
        </tr>
      </thead>
      <tbody>
        {endpoints.map((ep) => {
          // The row's requests in Explore (#977): this endpoint of the row's app, in the page's scope.
          const drill = (s: { status?: string; latency_min?: number }) =>
            exploreHrefFor(project, { range: q.range, env: q.env, app: ep.app_id || q.app, method: ep.method, path: ep.path, ...s });
          return (
            <tr key={`${ep.app_id} ${ep.method} ${ep.path}`} className="tr-row">
              <td className="tr-ep" data-label="Endpoint">
                <span className="tr-cell">
                  <a className="tr-ep__link" href={drill({})} title="Open its requests in Explore">
                    <b>{ep.method.toUpperCase()}</b> <code>{ep.path}</code>
                  </a>
                  <a className="tr-drill tr-ep__traces" href={endpointTracesHref(project, ep, { range: q.range, from: q.from, to: q.to, env: q.env, app: ep.app_id || q.app })} title="See this endpoint's stored traces">
                    Traces
                  </a>
                </span>
              </td>
              {apps ? (
                <td className="tr-app" data-label="App" data-col="app">
                  {appName(apps, ep.app_id)}
                </td>
              ) : null}
              <td className="tr-num" data-label="Requests" data-col="requests" title={total > 0 ? `${formatPercent(ep.requests / total)} of all requests` : undefined}>
                {formatCount(ep.requests)}
              </td>
              <td className="tr-num" data-label="4xx" data-col="client_errors">
                <Errors n={ep.client_errors} requests={ep.requests} href={drill({ status: "4xx" })} label="4xx responses" />
              </td>
              <td className="tr-num" data-label="5xx" data-col="server_errors">
                <Errors n={ep.server_errors} requests={ep.requests} href={drill({ status: "5xx" })} label="5xx responses" />
              </td>
              <td className="tr-num" data-label="p50" data-col="p50">
                {formatLatency(ep.p50_ms)}
              </td>
              <td className="tr-num" data-label="p95" data-col="p95">
                {ep.requests > 0 && ep.p95_ms > 0 ? (
                  <a
                    className="tr-drill"
                    href={drill({ latency_min: ep.p95_ms })}
                    title="See the requests at p95 or slower in Explore"
                    aria-label={`p95 ${formatLatency(ep.p95_ms)}: requests at p95 or slower in Explore`}
                  >
                    {formatLatency(ep.p95_ms)}
                  </a>
                ) : (
                  formatLatency(ep.p95_ms)
                )}
              </td>
              <td className="tr-num" data-label="Apdex" data-col="apdex">
                {formatApdex(ep.apdex)}
              </td>
              <td className="tr-num" data-label="Time spent" data-col="spent" title="Requests × average response time: where the API spends its time">
                {ep.total_time_ms !== undefined ? spentText(ep.total_time_ms) : <span className="tr-muted">–</span>}
              </td>
              {logCounts !== undefined ? (
                <td className="tr-num" data-label="Warnings" data-col="warnings">
                  <WarningCount
                    n={countOf(logCounts, endpointCountKey(ep.app_id, ep.method, ep.path))}
                    href={warningLogsHref(project, { range: q.range, env: q.env, from: q.from, to: q.to }, [`endpoint:eq:${ep.method.toUpperCase()} ${ep.path}`, `app:eq:${ep.app_id}`])}
                  />
                </td>
              ) : null}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * A sortable column header (#1001): a link ordering the table by the column, the other way when it
 * already is; `aria-sort` names the current order.
 */
function SortHeader({ sort, col, href, num, children }: { sort: EndpointSort; col: EndpointSortKey; href: string; num: boolean; children: string }) {
  const dir = ariaSort(sort, col);
  return (
    <th scope="col" className={num ? "tr-num" : undefined} aria-sort={dir} data-col={col}>
      <a className="tr-sort" href={href}>
        {children}
      </a>
    </th>
  );
}

/** An error count and its share; with `href` (#977) the count opens those requests in Explore. */
function Errors({ n, requests, href, label }: { n: number; requests: number; href?: string; label?: string }) {
  if (n <= 0) return <span className="tr-muted">0</span>;
  return (
    <>
      {href ? (
        <a className="tr-drill" href={href} title={label ? `See these ${label} in Explore` : undefined} aria-label={label ? `${formatCount(n)} ${label} in Explore` : undefined}>
          {formatCount(n)}
        </a>
      ) : (
        formatCount(n)
      )}{" "}
      <span className="tr-muted">({formatPercent(ratio(n, requests))})</span>
    </>
  );
}

/**
 * The stats line's Consumers: unique consumers (the users the SDK identified) with requests in
 * the scope, how many are new (first seen in it) or returning, and the requests they made. It
 * follows the range, environment, app, method and endpoint.
 */
export type Audience = { consumers: number; new: number; returning: number; requests: number };


/**
 * The filter bar's Status suggestions: the three levels (as the sidebar's Level rows), then the
 * codes with their requests under the other filters.
 */
function statusOptions(statuses: FacetValue[] | null): { value: string; label: string; count?: number }[] {
  const codes = (statuses ?? []).filter((v) => /^\d{3}$/.test(v.value));
  const sum = (first: string) => codes.filter((c) => first.includes(c.value[0])).reduce((n, c) => n + c.count, 0);
  return [
    { value: "2xx,3xx", label: "2xx–3xx (success)", count: sum("23") },
    { value: "4xx", label: "4xx (warning)", count: sum("4") },
    { value: "5xx", label: "5xx (error)", count: sum("5") },
    ...codes.map((c) => ({ value: c.value, label: c.value, count: c.count })),
  ];
}
