"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId } from "react";
import {
  type Correlation,
  type FacetCount,
  type PerfQuery,
  RANGE_MINUTES,
  correlate,
  deltaText,
  dependencyLabel,
  endpointsByTime,
  insightText,
  perfHref,
  perfScope,
  rankCorrelations,
  scopeConds,
  selectionCond,
  selectionText,
  slowPresets,
  topDependencies,
  valueCond,
} from "@/lib/apm";
import { formatBucket, formatCount } from "@/lib/consumers";
import { parseCond } from "@/lib/explore-query";
import { exploreUrl } from "@/lib/explore-query";
import { formatPercent } from "@/lib/format";
import type { DependencyKind, DependencyRow, EndpointTraffic, NamedApp, RequestFacetField, RequestTimelineBucket, TrafficLatency, TrafficPoint, TrafficSummary } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { KIND_LABEL, tracesHref } from "@/lib/traces";
import { TRAFFIC_RANGES, endpointHref, formatApdex, formatLatency, latencyTop, linePath, lineY, statusRows } from "@/lib/traffic";
import { LineMarks, Plot, StatusChart, TimeAxis, formatAxisCount } from "../traffic/charts";
import "../traffic/traffic.css";
import "./performance.css";

export interface OverviewData {
  summary: TrafficSummary | null;
  points: TrafficPoint[] | null;
  latency: TrafficLatency | null;
  endpoints: EndpointTraffic[] | null;
  deps: Record<"db" | "http" | "cache" | "queue", DependencyRow[] | null>;
}

export interface ExplorerData {
  latency: TrafficLatency | null;
  slowMs: number;
  timeline: RequestTimelineBucket[] | null;
  selectionTotal: number;
  baselineTotal: number;
  facets: { field: { field: RequestFacetField; label: string }; selection: FacetCount[]; baseline: FacetCount[] }[] | null;
}

const H = 160;
const RANGE_SHORT: Record<string, string> = { "1h": "1h", "6h": "6h", "24h": "24h", "7d": "7d" };

/**
 * The Performance section: Overview (what the API's response times and failures are, where the
 * time goes) and Explorer (which requests are slow or failing, and what they have in common).
 * Calm by default: series are neutral, the accent marks the one that matters, red means failure.
 */
export function PerformanceView({
  project,
  query: q,
  environments,
  overview,
  explorer,
  apps,
}: {
  project: string;
  query: PerfQuery;
  environments: readonly string[];
  overview: OverviewData | null;
  explorer: ExplorerData | null;
  apps: readonly NamedApp[];
}) {
  return (
    <div className="page pf">
      <header className="pf-head">
        <div className="pf-head__title">
          <h1>Performance</h1>
          <nav className="pf-tabs" aria-label="Performance">
            <Link href={perfHref(project, { ...q, tab: "overview" })} aria-current={q.tab === "overview" ? "page" : undefined} prefetch={false}>
              Overview
            </Link>
            <Link href={perfHref(project, { ...q, tab: "explorer" })} aria-current={q.tab === "explorer" ? "page" : undefined} prefetch={false}>
              Explorer
            </Link>
          </nav>
        </div>
        <div className="pf-head__scope">
          <EnvSelect project={project} query={q} environments={environments} />
          <div className="pf-seg" role="group" aria-label="Time range">
            {TRAFFIC_RANGES.map((r) => (
              <Link key={r} href={perfHref(project, { ...q, range: r })} aria-current={q.range === r ? "true" : undefined} prefetch={false}>
                {RANGE_SHORT[r]}
              </Link>
            ))}
          </div>
        </div>
      </header>
      {overview ? <Overview project={project} q={q} d={overview} apps={apps} /> : null}
      {explorer ? <Explorer project={project} q={q} d={explorer} apps={apps} /> : null}
    </div>
  );
}

function EnvSelect({ project, query: q, environments }: { project: string; query: PerfQuery; environments: readonly string[] }) {
  const router = useRouter();
  const id = useId();
  const options = q.env && !environments.includes(q.env) ? [...environments, q.env] : environments;
  return (
    <label className="pf-env" htmlFor={id}>
      <span className="sr-only">Environment</span>
      <select className="ah-field" id={id} value={q.env} onChange={(e) => router.push(perfHref(project, { ...q, env: e.target.value }))}>
        <option value="">All environments</option>
        {options.map((env) => (
          <option key={env} value={env}>
            {env}
          </option>
        ))}
      </select>
    </label>
  );
}

// Overview ---------------------------------------------------------------------------------

function Tile({ label, value, unit, sub, tone }: { label: string; value: string; unit?: string; sub?: string; tone?: "good" | "bad" | "flat" }) {
  return (
    <li className="pf-tile">
      <span className="pf-tile__label">{label}</span>
      <span className="pf-tile__value">
        {value}
        {unit ? <span className="pf-tile__unit"> {unit}</span> : null}
      </span>
      {sub ? <span className={`pf-tile__sub${tone ? ` is-${tone}` : ""}`}>{sub}</span> : null}
    </li>
  );
}

const latencyParts = (ms: number) => {
  const t = formatLatency(ms);
  const i = t.lastIndexOf(" ");
  return i > 0 ? { value: t.slice(0, i), unit: t.slice(i + 1) } : { value: t, unit: "" };
};

function Overview({ project, q, d, apps }: { project: string; q: PerfQuery; d: OverviewData; apps: readonly NamedApp[] }) {
  const manyApps = new Set((d.endpoints ?? []).map((e) => e.app_id)).size > 1;
  const s = d.summary;
  const prev = s?.previous;
  const rows = endpointsByTime(d.endpoints, RANGE_MINUTES[q.range]);
  const p50 = s ? latencyParts(s.p50_ms) : null;
  const p95 = s ? latencyParts(s.p95_ms) : null;
  const reqDelta = s ? deltaText(s.requests, prev?.requests, false) : null;
  const p50Delta = s ? deltaText(s.p50_ms, prev?.p50_ms, true, "ms") : null;
  const p95Delta = s ? deltaText(s.p95_ms, prev?.p95_ms, true, "ms") : null;
  const apdexDelta = s && s.apdex !== null && s.apdex !== undefined ? deltaText(s.apdex, prev?.apdex, false, "pts") : null;
  const failure = s && s.requests ? (s.client_errors + s.server_errors) / s.requests : 0;
  const explorer = perfHref(project, { ...q, tab: "explorer" });
  return (
    <>
      <p className="pf-lead">
        {s ? `${formatCount(s.requests)} requests in ${perfScope(q)}.` : "We couldn’t load response times just now."}{" "}
        <Link href={explorer} prefetch={false}>
          Find what slow requests have in common
        </Link>
      </p>
      {s ? (
        <ul className="pf-tiles" aria-label="Key numbers">
          <Tile label="Requests" value={formatCount(s.requests)} sub={reqDelta?.text} tone={reqDelta ? "flat" : undefined} />
          <Tile label="Throughput" value={formatCount(Math.round(s.requests_per_minute))} unit="req/min" sub={s.current_per_minute !== undefined ? `${formatCount(Math.round(s.current_per_minute))} req/min now` : undefined} />
          <Tile label="p50 latency" value={p50?.value ?? "–"} unit={p50?.unit} sub={p50Delta?.text} tone={p50Delta?.tone} />
          <Tile label="p95 latency" value={p95?.value ?? "–"} unit={p95?.unit} sub={p95Delta?.text} tone={p95Delta?.tone} />
          <Tile
            label="Failure rate"
            value={formatPercent(failure, { digits: 1 }).replace("%", "")}
            unit="%"
            sub={`5xx ${formatCount(s.server_errors)} · 4xx ${formatCount(s.client_errors)}`}
            tone={s.server_errors ? "bad" : "flat"}
          />
          <Tile label="Apdex" value={formatApdex(s.apdex)} sub={apdexDelta?.text} tone={apdexDelta?.tone} />
        </ul>
      ) : null}

      <div className="pf-charts">
        <section className="pf-card" aria-label="Requests over time">
          <h2 className="pf-card__title">
            Requests <span>by status</span>
          </h2>
          {d.points?.length ? (
            <StatusChart label="Requests" summary={`Requests over ${perfScope(q)}, by status.`} rows={statusRows(d.points)} range={q.range} />
          ) : (
            <p className="pf-empty">{d.points === null ? "We couldn’t load requests over time just now." : "No requests in this window."}</p>
          )}
        </section>
        <section className="pf-card" aria-label="Latency over time">
          <h2 className="pf-card__title">
            Latency <span>p50 · p95</span>
          </h2>
          {d.latency?.points?.length ? (
            <PercentileChart rows={d.latency.points} range={q.range} />
          ) : (
            <p className="pf-empty">{d.latency === null ? "We couldn’t load latency just now." : "No requests in this window."}</p>
          )}
        </section>
      </div>

      <div className="pf-deps">
        {(["db", "http", "cache", "queue"] as const).map((k) => (
          <DependencyCard key={k} project={project} q={q} kind={k} rows={d.deps[k]} />
        ))}
      </div>

      <section className="pf-card pf-card--table" aria-label="Endpoints by time spent">
        <div className="pf-card__head">
          <h2 className="pf-card__title">
            Endpoints <span>by time spent</span>
          </h2>
        </div>
        {d.endpoints === null ? (
          <p className="pf-empty">We couldn’t load endpoints just now.</p>
        ) : rows.length ? (
          <div className="pf-scroll">
            <table className="pf-table">
              <thead>
                <tr>
                  <th scope="col">Endpoint</th>
                  <th scope="col" className="tbl-num">
                    Req/min
                  </th>
                  <th scope="col" className="tbl-num">
                    p50
                  </th>
                  <th scope="col" className="tbl-num">
                    p95
                  </th>
                  <th scope="col" className="tbl-num">
                    Failure rate
                  </th>
                  <th scope="col" className="tbl-num">
                    Apdex
                  </th>
                  <th scope="col" className="tbl-num">
                    Time spent
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 25).map(({ ep, perMin, share }) => (
                  <tr key={`${ep.app_id}${ep.method}${ep.path}`}>
                    <td>
                      <Link className="pf-ep" href={endpointHref(project, ep, { range: q.range, env: q.env })} prefetch={false}>
                        <span className="pf-ep__method">{ep.method}</span>
                        <span className="pf-ep__path">{ep.path}</span>
                      </Link>
                      {manyApps ? <span className="pf-ep__app">{apps.find((a) => a.id === ep.app_id)?.name ?? ""}</span> : null}
                    </td>
                    <td className="tbl-num">{perMin < 1 ? perMin.toFixed(2) : formatCount(Math.round(perMin))}</td>
                    <td className="tbl-num">{formatLatency(ep.p50_ms)}</td>
                    <td className="tbl-num">{formatLatency(ep.p95_ms)}</td>
                    <td className={`tbl-num${ep.server_errors ? " is-bad" : ""}`}>{formatPercent(ep.error_rate)}</td>
                    <td className="tbl-num">{formatApdex(ep.apdex)}</td>
                    <td className="tbl-num">
                      <span className="pf-share">
                        <span className="pf-meter" aria-hidden="true">
                          <span style={{ width: `${Math.max(2, Math.round(share * 100))}%` }} />
                        </span>
                        {formatPercent(share, { digits: 0 })}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="pf-empty">No endpoint answered a request in this window.</p>
        )}
        {rows.length > 25 ? <p className="pf-foot">Showing 25 of {rows.length} endpoints, by time spent.</p> : null}
      </section>
    </>
  );
}

const DEP_TITLE: Record<DependencyKind, string> = { db: "Slowest queries", http: "Outbound HTTP", cache: "Cache", queue: "Queues", other: "Other" };

function DependencyCard({ project, q, kind, rows }: { project: string; q: PerfQuery; kind: "db" | "http" | "cache" | "queue"; rows: DependencyRow[] | null }) {
  const top = topDependencies(rows);
  return (
    <section className="pf-card pf-dep" aria-label={DEP_TITLE[kind]}>
      <div className="pf-card__head">
        <h2 className="pf-card__title">
          {DEP_TITLE[kind]} <span>by time spent</span>
        </h2>
        <Link className="pf-link" href={tracesHref(project, { tab: "dependencies", kind, range: q.range, env: q.env })} prefetch={false}>
          View all
        </Link>
      </div>
      {rows === null ? (
        <p className="pf-empty">We couldn’t load {KIND_LABEL[kind].toLowerCase()} just now.</p>
      ) : top.length ? (
        <ul className="pf-dep__list">
          {top.map(({ row, share }) => (
            <li key={`${row.system}${row.target}${row.operation}`}>
              <code title={dependencyLabel(row)}>{dependencyLabel(row)}</code>
              <span className="tbl-num">{formatLatency(row.avg_ms)}</span>
              <span className="pf-meter" aria-hidden="true">
                <span style={{ width: `${Math.max(2, Math.round(share * 100))}%` }} />
              </span>
              <span className="tbl-num">{formatPercent(share, { digits: 0 })}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="pf-empty">No {KIND_LABEL[kind].toLowerCase()} calls in stored traces.</p>
      )}
    </section>
  );
}

/** p50 and p95 over time: p50 neutral, p95 the accent. */
function PercentileChart({ rows, range }: { rows: { ts: string; p50_ms: number; p95_ms: number }[]; range: PerfQuery["range"] }) {
  const tz = useTimeZone();
  const p50 = rows.map((r) => r.p50_ms);
  const p95 = rows.map((r) => r.p95_ms);
  const top = latencyTop([...p50, ...p95]);
  return (
    <figure className="tr-chart">
      <ul className="tr-legend" aria-label="Latency legend">
        <li>
          <span className="tr-swatch pf-sw-p50" aria-hidden="true" />
          p50
        </li>
        <li>
          <span className="tr-swatch tr-fill-line" aria-hidden="true" />
          p95
        </li>
      </ul>
      <Plot
        label="Latency"
        summary="p50 and p95 response time over the window."
        scale={{ top, format: formatLatency }}
        hover={{
          count: rows.length,
          title: (i) => formatBucket(rows[i].ts, range, tz),
          rows: (i) => [
            { label: "p50", value: formatLatency(p50[i]), swatch: "pf-sw-p50" },
            { label: "p95", value: formatLatency(p95[i]), swatch: "tr-sw-line" },
          ],
          marks: (i, w) => (
            <LineMarks
              i={i}
              count={rows.length}
              w={w}
              dots={[
                { y: lineY(p50[i], H, top), className: "pf-dot--p50" },
                { y: lineY(p95[i], H, top), className: "tr-dot--accent" },
              ]}
            />
          ),
        }}
      >
        {(w, active) => {
          const slot = rows.length ? w / rows.length : w;
          return (
            <>
              {rows.map((r, i) => (
                <rect key={r.ts} className={`tr-hit${active === i ? " is-on" : ""}`} x={i * slot} y={0} width={slot} height={H} />
              ))}
              <path className="tr-line pf-line--p50" d={linePath(p50, w, H, top)} />
              <path className="tr-line" d={linePath(p95, w, H, top)} />
            </>
          );
        }}
      </Plot>
      <TimeAxis rows={rows} range={range} inset />
    </figure>
  );
}

// Explorer ---------------------------------------------------------------------------------

function Explorer({ project, q, d, apps }: { project: string; q: PerfQuery; d: ExplorerData; apps: readonly NamedApp[] }) {
  const s = d.latency?.summary;
  const what = selectionText(q, d.slowMs);
  const sel = selectionCond(q, d.slowMs);
  const base = scopeConds(q);
  const named = (f: { field: { field: RequestFacetField } }, values: FacetCount[]) =>
    f.field.field === "app" ? values.map((v) => ({ ...v, label: apps.find((a) => a.id === v.value)?.name ?? v.label })) : values;
  const correlations: Correlation[] = d.facets
    ? rankCorrelations(d.facets.flatMap((f) => correlate(f.field, named(f, f.selection), named(f, f.baseline), d.selectionTotal, d.baselineTotal)))
    : [];
  const top = correlations[0];
  const explore = (conds: string[]) =>
    exploreUrl(project, {
      range: q.range,
      conds: conds.map(parseCond).filter((c): c is NonNullable<ReturnType<typeof parseCond>> => c !== null),
    });
  const presets = s ? slowPresets(s) : [];
  return (
    <>
      <div className="pf-builder">
        <div className="pf-red" role="group" aria-label="Select">
          <Link href={perfHref(project, { ...q, mode: "duration" })} aria-current={q.mode === "duration" ? "true" : undefined} prefetch={false}>
            <span>Duration</span>
            <strong>{s ? `p95 ${formatLatency(s.p95_ms)}` : "–"}</strong>
          </Link>
          <Link href={perfHref(project, { ...q, mode: "errors" })} aria-current={q.mode === "errors" ? "true" : undefined} prefetch={false}>
            <span>Errors</span>
            <strong>{d.timeline ? `${formatCount(d.timeline.reduce((n, b) => n + b.server_errors, 0))} 5xx · ${formatCount(d.timeline.reduce((n, b) => n + b.client_errors, 0))} 4xx` : "–"}</strong>
          </Link>
        </div>
        <div className="pf-chips" role="group" aria-label={q.mode === "duration" ? "Slower than" : "Failures"}>
          <span className="pf-chips__label">{q.mode === "duration" ? "Slower than" : "Status"}</span>
          {q.mode === "duration"
            ? presets.map((p) => (
                <Link key={p.label} href={perfHref(project, { ...q, slow: p.ms })} aria-current={d.slowMs === p.ms ? "true" : undefined} prefetch={false}>
                  {p.label} <span>{formatLatency(p.ms)}</span>
                </Link>
              ))
            : (["5xx", "4xx"] as const).map((f) => (
                <Link key={f} href={perfHref(project, { ...q, fail: f })} aria-current={q.fail === f ? "true" : undefined} prefetch={false}>
                  {f}
                </Link>
              ))}
        </div>
      </div>

      <section className="pf-card" aria-label={q.mode === "duration" ? "Response time distribution" : "Failures over time"}>
        <h2 className="pf-card__title">
          {q.mode === "duration" ? "Response time distribution" : "Requests"} <span>{q.mode === "duration" ? `selected: slower than ${formatLatency(d.slowMs)}` : "by status"}</span>
        </h2>
        {q.mode === "duration" ? (
          d.latency?.histogram?.length ? (
            <Histogram buckets={d.latency.histogram} threshold={d.slowMs} />
          ) : (
            <p className="pf-empty">No requests in this window.</p>
          )
        ) : d.timeline?.length ? (
          <StatusChart label="Requests by status" summary="Requests over the window by status." rows={d.timeline.map((b) => ({ ts: b.ts, successful: b.successful, client_errors: b.client_errors, server_errors: b.server_errors }))} range={q.range} />
        ) : (
          <p className="pf-empty">No requests in this window.</p>
        )}
      </section>

      <div className="pf-insight" role="note">
        <p>{insightText(top, what, d.selectionTotal)}</p>
        <div className="pf-insight__actions">
          {top ? (
            <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={explore([...base, sel, valueCond(top)])} prefetch={false}>
              Show in Explore
            </Link>
          ) : null}
          <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={explore([...base, sel])} prefetch={false}>
            All {d.selectionTotal ? formatCount(d.selectionTotal) : ""} {q.mode === "duration" ? "slow" : "failed"} requests
          </Link>
        </div>
      </div>

      <section className="pf-card pf-card--table" aria-label="Correlations">
        <div className="pf-card__head">
          <h2 className="pf-card__title">
            Correlations <span>{correlations.length}</span>
          </h2>
          <span className="pf-hint">
            Selection: {what} · Baseline: all requests in {perfScope(q)}
          </span>
        </div>
        {d.facets === null ? (
          <p className="pf-empty">We couldn’t compare the selection with all requests just now.</p>
        ) : !d.selectionTotal ? (
          <p className="pf-empty">Nothing is selected: no {what} in this window.</p>
        ) : correlations.length ? (
          <div className="pf-scroll">
            <table className="pf-table pf-corr">
              <thead>
                <tr>
                  <th scope="col">Attribute = value</th>
                  <th scope="col">In {q.mode === "duration" ? "slow" : "failed"} requests</th>
                  <th scope="col">In all requests</th>
                  <th scope="col" className="tbl-num" title="Share in the selection less share in all requests, in points.">
                    Score
                  </th>
                  <th scope="col">Impact</th>
                  <th scope="col" className="tbl-num">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {correlations.slice(0, 15).map((c) => (
                  <tr key={`${c.field}=${c.value}`}>
                    <td>
                      <code className="pf-kv">
                        <span>{c.fieldLabel}</span> = {c.label}
                      </code>
                    </td>
                    <td>
                      <span className="pf-share">
                        <span className="pf-meter pf-meter--sel" aria-hidden="true">
                          <span style={{ width: `${Math.round(c.selectionShare * 100)}%` }} />
                        </span>
                        {formatPercent(c.selectionShare, { digits: 0 })}
                      </span>
                    </td>
                    <td>
                      <span className="pf-share">
                        <span className="pf-meter" aria-hidden="true">
                          <span style={{ width: `${Math.round(c.baselineShare * 100)}%` }} />
                        </span>
                        {formatPercent(c.baselineShare, { digits: 0 })}
                      </span>
                    </td>
                    <td className="tbl-num">{c.score.toFixed(2)}</td>
                    <td>
                      <span className={`pf-impact is-${c.impact}`}>{c.impact === "high" ? "High" : c.impact === "medium" ? "Medium" : "Low"}</span>
                    </td>
                    <td className="tbl-num">
                      <Link className="pf-link" href={explore([...base, sel, valueCond(c)])} prefetch={false}>
                        Explore
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="pf-empty">No attribute value stands out: the {what} look like all requests.</p>
        )}
        <p className="pf-foot">
          Compared {formatCount(d.selectionTotal)} selected requests with {formatCount(d.baselineTotal)} in {perfScope(q)}, across release, endpoint, consumer, consumer group, app, environment, method
          {q.mode === "duration" ? " and status" : ""}. Counts are exact, from every request.
        </p>
      </section>
    </>
  );
}

/** The response time histogram: buckets over the threshold in the accent, the rest neutral. */
function Histogram({ buckets, threshold }: { buckets: NonNullable<TrafficLatency["histogram"]>; threshold: number }) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  const selected = buckets.filter((b) => b.from_ms >= threshold).reduce((n, b) => n + b.count, 0);
  return (
    <figure className="pf-hist" aria-label={`Response time histogram: ${formatCount(selected)} requests in buckets at or over ${formatLatency(threshold)}.`}>
      <div className="pf-hist__bars">
        {buckets.map((b) => (
          <div key={b.from_ms} className={`pf-hist__bar${b.from_ms >= threshold || (b.to_ms !== undefined && b.to_ms > threshold && b.from_ms < threshold) ? " is-sel" : ""}`} title={`${formatLatency(b.from_ms)}${b.to_ms !== undefined ? `–${formatLatency(b.to_ms)}` : "+"}: ${formatCount(b.count)}`}>
            <span style={{ height: `${Math.max(b.count ? 2 : 0, (b.count / max) * 100)}%` }} />
          </div>
        ))}
      </div>
      <div className="pf-hist__axis" aria-hidden="true">
        {buckets.map((b, i) => (
          <span key={b.from_ms}>{i % 2 === 0 ? formatLatency(b.from_ms) : ""}</span>
        ))}
      </div>
      <figcaption className="sr-only">{formatAxisCount(selected)} selected</figcaption>
    </figure>
  );
}
