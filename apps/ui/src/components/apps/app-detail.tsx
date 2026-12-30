import Link from "next/link";
import { APPS_LOAD_FAILED, type AppState, ageText, appsHref, beforeWords, quietFor, reportingIn, sdkText, stateText, worstEndpoints } from "@/lib/apps";
import { formatCount, formatPerMinute } from "@/lib/consumers";
import { exploreHrefFor } from "@/lib/explore";
import { formatInstant } from "@/lib/explore-timeline";
import { formatBytes, formatPercent, ratio } from "@/lib/format";
import type { AppInstance, AppTraffic, EndpointTraffic, TrafficPoint } from "@/lib/identity";
import { sameDay } from "@/lib/time-zone";
import { ENDPOINTS_LOAD_FAILED, type TrafficState, formatLatency, trafficHref } from "@/lib/traffic";
import { Notice } from "../notice";
import { SettingsCard, StatTile, StatTiles } from "../settings/settings";
import { EmptyState, ErrorState } from "../states";
import { TrafficTimeline } from "../traffic/timeline";
import { AppsHeader } from "./scope";
import "./apps.css";

/**
 * `/project/<project>/apps/<app>`: what is wrong with one app and where. The problem first, with
 * the requests behind it one click away, then its numbers against the period before, its requests
 * over time and its endpoints, the most 5xx first. When nothing reports, the last instance heard
 * from is shown too.
 */
export function AppDetailView({
  project,
  slug,
  query: q,
  app,
  state,
  bucketSeconds,
  series,
  endpoints,
  instance,
  envCounts,
  now,
  tz,
}: {
  project: string;
  slug: string;
  query: TrafficState;
  /** Null when the apps could not be read. */
  app: AppTraffic | null;
  state: AppState | null;
  bucketSeconds: number;
  /** Requests and p95 over time; null when they could not be read (the apps read still has the requests). */
  series: TrafficPoint[] | null;
  /** Null when they could not be read. */
  endpoints: EndpointTraffic[] | null;
  /** The last instance heard from; read only when none reports. */
  instance: AppInstance | null;
  envCounts: { value: string; label: string; count: number }[] | null;
  now: number;
  tz: string;
}) {
  const here = appsHref(project, q, slug);
  const scope = { project, slug, query: q, envCounts };
  if (!app || !state) {
    return (
      <div className="page st ap">
        <AppsHeader {...scope} title={slug} />
        <ErrorState text={APPS_LOAD_FAILED} href={here} />
      </div>
    );
  }
  const calm = state.tone === "ok" || state.tone === "none";
  const rows = worstEndpoints(endpoints ?? []);
  return (
    <div className="page st ap">
      <AppsHeader {...scope} title={app.name} summary={[calm ? stateText(state) : "", sdkText(app.reporting?.sdks)].filter(Boolean).join(" · ") || undefined} />
      <div className="st-stack">
        {calm ? null : <Problem project={project} query={q} app={app} state={state} top={rows[0]} instance={instance} now={now} tz={tz} />}
        {instance ? <LastInstance instance={instance} now={now} /> : null}
        {app.requests > 0 ? (
          <>
            <div className="st-card ap-chart">
              <Numbers query={q} app={app} state={state} bucketSeconds={bucketSeconds} now={now} />
              <TrafficTimeline
                points={series ?? (app.points ?? []).map((p) => ({ ...p, p95_ms: 0 }))}
                latency={series ? "p95" : "failed"}
                page={appsHref(project, { ...q, from: "__FROM__", to: "__TO__" }, slug)}
                summary={[{ n: formatPerMinute(app.requests_per_minute), word: "requests/min" }]}
              />
            </div>
            {endpoints === null ? <ErrorState text={ENDPOINTS_LOAD_FAILED} href={here} /> : rows.length > 0 ? <Endpoints project={project} query={q} app={app} rows={rows} /> : null}
          </>
        ) : (
          <EmptyState>No requests in this time range.</EmptyState>
        )}
      </div>
    </div>
  );
}

/** The problem in one sentence of facts, and the way to the requests behind it. */
function Problem({ project, query: q, app, state, top, instance, now, tz }: { project: string; query: TrafficState; app: AppTraffic; state: AppState; top?: EndpointTraffic; instance: AppInstance | null; now: number; tz: string }) {
  const scope = { range: q.range, env: q.env, from: q.from, to: q.to, app: app.app_id };
  let title = state.reason;
  let text = "";
  let link = { label: "View last requests", href: exploreHrefFor(project, scope) };
  if (state.kind === "failing" || state.kind === "degraded") {
    text = top && top.server_errors > 0 ? `${formatPercent(ratio(top.server_errors, app.server_errors), { digits: 0 })} of the failed requests are ${top.method.toUpperCase()} ${top.path}.` : `${formatCount(app.server_errors)} requests failed.`;
    link = { label: "View failed requests", href: exploreHrefFor(project, { ...scope, status: "5xx" }) };
  } else if (state.kind === "slow") {
    text = `1 in 20 requests takes ${formatLatency(app.p95_ms)} or longer.`;
    link = { label: "View slow requests", href: exploreHrefFor(project, { ...scope, latency_min: app.p95_ms }) };
  } else {
    const at = reportingIn(app, q.env)?.last_seen_at ?? "";
    title = `No heartbeat${q.env ? ` from ${q.env}` : ""} for ${ageText(at, now)}`;
    text = `The last one arrived at ${formatInstant(at, { tz, withDay: !sameDay(Date.parse(at), now, tz) })}.`;
    const r = instance?.resources;
    if (r?.mem_pct && r.mem_pct >= 90 && r.mem_working_set && r.mem_limit) text += ` Memory was then at ${Math.round(r.mem_pct)}% of its limit, ${formatBytes(r.mem_working_set)} of ${formatBytes(r.mem_limit)}.`;
  }
  return (
    <Notice
      tone={state.tone === "error" ? "error" : "warn"}
      title={title}
      action={
        <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={link.href}>
          {link.label}
        </Link>
      }
    >
      <p>{text}</p>
    </Notice>
  );
}

function Numbers({ query: q, app, state, bucketSeconds, now }: { query: TrafficState; app: AppTraffic; state: AppState; bucketSeconds: number; now: number }) {
  const before = beforeWords(q);
  const prev = app.previous;
  const none = `No requests ${before}`;
  const quiet = state.kind === "silent" && !(q.from && q.to) ? quietFor(app.points, bucketSeconds, now) : "";
  const tone = state.tone === "error" ? "err" : "warn";
  return (
    <StatTiles joined>
      <StatTile label="Requests" value={formatCount(app.requests)} sub={quiet ? `None in the last ${quiet}` : prev ? `${formatCount(prev.requests)} ${before}` : none} tone={quiet ? "err" : undefined} />
      <StatTile
        label="5xx rate"
        value={formatPercent(ratio(app.server_errors, app.requests))}
        sub={prev ? `${formatPercent(ratio(prev.server_errors, prev.requests))} ${before}` : none}
        tone={state.kind === "failing" || state.kind === "degraded" ? tone : undefined}
      />
      <StatTile label="p95 latency" value={formatLatency(app.p95_ms)} sub={prev ? `${formatLatency(prev.p95_ms)} ${before}` : none} tone={state.kind === "slow" ? tone : undefined} />
    </StatTiles>
  );
}

function Endpoints({ project, query: q, app, rows }: { project: string; query: TrafficState; app: AppTraffic; rows: EndpointTraffic[] }) {
  const drill = (ep: EndpointTraffic, status?: string) => exploreHrefFor(project, { range: q.range, env: q.env, from: q.from, to: q.to, app: app.app_id, method: ep.method, path: ep.path, status });
  const errors = (ep: EndpointTraffic, n: number, status: string) =>
    n > 0 ? (
      <Link className="cp-link ap-over" href={drill(ep, status)} aria-label={`${formatCount(n)} ${status} responses in Explore`}>
        {formatCount(n)} ({formatPercent(ratio(n, ep.requests))})
      </Link>
    ) : (
      "0"
    );
  return (
    <SettingsCard
      title="Endpoints"
      description={rows[0].server_errors > 0 ? "Most 5xx first" : "Busiest first"}
      actions={
        <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={trafficHref(project, { range: q.range, env: q.env, from: q.from, to: q.to, app: app.app_id })}>
          View all in Traffic
        </Link>
      }
    >
      <div className="st-table-wrap">
        <table className="st-table ap-table" aria-label="Endpoints">
          <thead>
            <tr>
              <th scope="col">Endpoint</th>
              {["Requests", "4xx", "5xx", "p95"].map((h) => (
                <th key={h} scope="col" className="tbl-num">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((ep) => (
              <tr key={`${ep.method} ${ep.path}`} className="ap-hit">
                <th scope="row" className="mono">
                  <Link className="ap-link" href={drill(ep)}>
                    <span className="ap-muted">{ep.method.toUpperCase()}</span> {ep.path}
                  </Link>
                </th>
                <td className="tbl-num" data-label="Requests">{formatCount(ep.requests)}</td>
                <td className="tbl-num" data-label="4xx">{errors(ep, ep.client_errors, "4xx")}</td>
                <td className="tbl-num" data-label="5xx">{errors(ep, ep.server_errors, "5xx")}</td>
                <td className="tbl-num" data-label="p95">{formatLatency(ep.p95_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}

/** The last instance heard from, as its last heartbeat described it. */
function LastInstance({ instance: i, now }: { instance: AppInstance; now: number }) {
  const r = i.resources;
  return (
    <SettingsCard title="Last instance" description="As its last heartbeat described it">
      <div className="st-table-wrap">
        <table className="st-table ap-table" aria-label="Last instance">
          <thead>
            <tr>
              <th scope="col">Instance</th>
              {["CPU", "Memory", "Started", "Last heartbeat"].map((h) => (
                <th key={h} scope="col" className="tbl-num">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">
                <span className="mono">{i.pod_name || i.hostname || i.instance_id}</span>
                <span className="ap-state">{i.runtime}</span>
              </th>
              <td className="tbl-num" data-label="CPU">{r?.cpu_pct == null ? "–" : `${Math.round(r.cpu_pct)}%`}</td>
              <td className="tbl-num" data-label="Memory">{r?.mem_working_set == null ? "–" : `${formatBytes(r.mem_working_set)}${r.mem_limit && r.mem_pct != null ? ` (${Math.round(r.mem_pct)}% of ${formatBytes(r.mem_limit)})` : ""}`}</td>
              <td className="tbl-num" data-label="Started">{ageText(i.process_start_time || i.first_seen_at, now)} ago</td>
              <td className="tbl-num" data-label="Last heartbeat">{ageText(i.last_seen_at, now)} ago</td>
            </tr>
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}
