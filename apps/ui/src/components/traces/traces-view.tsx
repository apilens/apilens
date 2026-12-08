import Link from "next/link";
import { formatCount } from "@/lib/consumers";
import { failureShare, hasBreakdown, shownParts, timeShares } from "@/lib/dependencies";
import { estimateText, joinLatency } from "@/lib/estimates";
import type { Dependencies, DependencyApps, DependencyConsumers, DependencyEndpoints, DependencyLatency, DependencyRow, DependencySpans, DependencyTimeseries, SpanSearch, SpanStats, TraceHistogram, Traces } from "@/lib/identity";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { projectHref } from "@/lib/routes";
import {
  HISTOGRAM_NOTE,
  KIND_LABEL,
  MAX_TRACE_OFFSET,
  N_PLUS_ONE,
  SAMPLED_NOTE,
  SPAN_SEARCH_NOTE,
  SPAN_SORTS,
  SPAN_STATS_NOTE,
  type TracesQuery,
  depKey,
  depName,
  filterChips,
  hasListFilter,
  hasSpanFilter,
  histogramBars,
  isNPlusOne,
  parseDepKey,
  perRequestText,
  searchFields,
  shareText,
  spanQueryFields,
  spanTracesHref,
  traceBadge,
  traceBreakdown,
  traceHref,
  traceName,
  tracesHref,
} from "@/lib/traces";
import { formatLatency, scopeText } from "@/lib/traffic";
import { CallTime } from "../ai/when";
import { Pagination } from "../pagination/pagination";
import { ErrorState } from "../states";
import { DependencyCallsChart, TimeSplitChart } from "./dependency-charts";
import { EstimateMark } from "./estimate-mark";
import { OutboundStatus } from "./outbound-status";
import { TracesTabs } from "./tabs";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "../ai/ai.css";
import "./traces.css";

/** What the open tab read: its own answer (null when the API could not answer). */
export type TracesData = TraceListData | DependenciesData | SpansData;

/**
 * The Traces tab's reads: a page of the list with the duration histogram of its filter, or, when
 * the URL carries a span search, the traces that search found. `undefined` is a read the page did not make.
 */
export interface TraceListData {
  tab: "traces";
  list: Traces | null | undefined;
  histogram: TraceHistogram | null | undefined;
  search: SpanSearch | null | undefined;
}

/** The Spans tab's read: the span names of the stored spans, estimated (ADR 0018). */
export interface SpansData {
  tab: "spans";
  stats: SpanStats | null;
}

/** The Dependencies tab's reads. `undefined` is a read the page did not make: the per-app one under an app filter, the detail ones without an open dependency. */
export interface DependenciesData {
  tab: "dependencies";
  deps: Dependencies | null;
  /** The per-call percentiles, estimated from stored spans; null when that read failed, and the table then shows dashes. */
  latency: DependencyLatency | null;
  time: DependencyTimeseries | null;
  apps: DependencyApps | null | undefined;
  callers: DependencyEndpoints | null | undefined;
  consumers: DependencyConsumers | null | undefined;
  examples: DependencySpans | null | undefined;
}

/** The Traces view (ADR 0012): its tabs over the page's scope, then the open tab. */
export function TracesView({ project, query: q, params, data }: { project: string; query: TracesQuery; params: SearchParams; data: TracesData }) {
  const chips = filterChips(project, q, formatLatency);
  return (
    <div className="page tr ai tc">
      <TracesTabs project={project} query={q} />
      {chips.length ? (
        <ul className="ai-chips" aria-label="Filters">
          {chips.map((c) => (
            <li key={c.key}>
              <span>{c.label}</span>
              <Link href={c.href} scroll={false} prefetch={false} aria-label={`Remove ${c.label}`}>
                ×
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {data.tab === "traces" ? (
        <>
          <SpanSearchForm project={project} query={q} />
          {q.span ? <SpanSearchResults project={project} query={q} found={data.search ?? null} /> : <TraceList project={project} query={q} params={params} list={data.list ?? null} histogram={data.histogram ?? null} />}
        </>
      ) : data.tab === "spans" ? (
        <SpansTab project={project} query={q} stats={data.stats} />
      ) : (
        <DependenciesTab project={project} query={q} data={data} />
      )}
    </div>
  );
}

const pageable = (total: number, per: number) => Math.min(total, MAX_TRACE_OFFSET + per);

/** Finds traces by the name of a span they contain: a plain GET form, so the search is the URL's `span`. */
function SpanSearchForm({ project, query: q }: { project: string; query: TracesQuery }) {
  return (
    <form className="tc-search" action={projectHref(project, "traces")} method="get" role="search" aria-label="Find traces by span name">
      {searchFields(project, q).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <label className="exf-search">
        <input type="search" name="span" defaultValue={q.span} maxLength={256} autoComplete="off" placeholder="Find traces by a span’s name, e.g. SELECT orders" aria-label="Span name" />
      </label>
      <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm">
        Search spans
      </button>
    </form>
  );
}

/** The traces a span search found: one row per trace with its slowest matching span. Stored spans only. */
function SpanSearchResults({ project, query: q, found }: { project: string; query: TracesQuery; found: SpanSearch | null }) {
  const scope = scopeText(q);
  if (found === null) return <ErrorState text="The span search couldn’t be run just now." href={tracesHref(project, q)} />;
  if (!found.traces.length) {
    return (
      <p className="tr-empty" role="status">
        No stored span matches in {scope}. {SPAN_SEARCH_NOTE}
      </p>
    );
  }
  return (
    <section className="tr-sec tr-sec--table" aria-label="Span search">
      <div className="tr-sec__head">
        <h2>Traces with a matching span</h2>
        <span className="tr-sec__meta">
          {found.more ? `The first ${formatCount(found.traces.length)}` : formatCount(found.traces.length)} in {scope}, by their {q.sort === "slowest" ? "slowest" : "latest"} match
        </span>
      </div>
      <p className="ai-note tc-note">{SPAN_SEARCH_NOTE}</p>
      <div className="tr-tablewrap">
        <div className="tr-scroll">
          <table className="tr-table ai-table tc-table" aria-label="Traces with a matching span">
            <thead>
              <tr>
                <th scope="col">First match</th>
                <th scope="col">Slowest matching span</th>
                <th scope="col">Trace</th>
                <th scope="col" className="tr-num">
                  Matches
                </th>
                <th scope="col" className="tr-num">
                  Slowest
                </th>
              </tr>
            </thead>
            <tbody>
              {found.traces.map((t) => (
                <tr key={t.trace_id} className="tr-row">
                  <td>
                    <Link className="tr-ep__link" href={traceHref(project, t.trace_id)} prefetch={false}>
                      <CallTime at={t.first} />
                    </Link>
                  </td>
                  <td>
                    <code>{t.name || t.span_id}</code>
                    {t.service_name ? <span className="tr-muted"> · {t.service_name}</span> : null}
                    {t.errors ? (
                      <span className="ai-failed">
                        {" "}
                        {t.errors} failed
                      </span>
                    ) : null}
                  </td>
                  <td className={t.path ? undefined : "tr-muted"}>{t.path ? <code>{`${t.method} ${t.path}`.trim()}</code> : "–"}</td>
                  <td className="tr-num">{formatCount(t.matches)}</td>
                  <td className="tr-num">{formatLatency(t.duration_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {found.more ? <p className="tr-fnote ai-more">More traces match than are listed. Narrow the search or the time range to reach them.</p> : null}
    </section>
  );
}

/**
 * How long the stored traces of the list's filter took, per duration bucket (its duration bounds
 * aside, so a chosen bucket shows among the others). A bar narrows the list to its bucket; the
 * chosen one lets go again. Nothing is drawn when no stored trace matched.
 */
function DurationHistogram({ project, query: q, histogram }: { project: string; query: TracesQuery; histogram: TraceHistogram | null }) {
  const bars = histogramBars(histogram, q, formatLatency);
  if (!histogram || !bars.length) return null;
  return (
    <section className="tr-sec tc-hist" aria-label="Trace durations">
      <div className="tr-sec__head">
        <h2>Duration of stored traces</h2>
        <span className="tr-sec__meta">
          {formatCount(histogram.total)} stored {histogram.total === 1 ? "trace" : "traces"}; pick a bar to list its traces
        </span>
      </div>
      <p className="ai-note tc-note">{HISTOGRAM_NOTE}</p>
      <ol className="tc-hist__bars">
        {bars.map((b) => {
          const count = b.traces ? `${formatCount(b.traces)} stored ${b.traces === 1 ? "trace" : "traces"}` : "no stored traces";
          return (
            <li key={b.min}>
              <Link
                className={`tc-hist__bar${b.on ? " is-on" : ""}`}
                href={tracesHref(project, b.on ? { ...q, min: 0, max: 0 } : { ...q, min: b.min, max: b.max })}
                scroll={false}
                prefetch={false}
                aria-current={b.on ? "true" : undefined}
                aria-label={`${b.label}: ${count}${b.on ? "; click to clear" : ""}`}
                title={`${b.label}: ${count}`}
              >
                <span className="tc-hist__n">{b.traces ? formatCount(b.traces) : ""}</span>
                <span className="tc-hist__col" aria-hidden="true">
                  <span className="tc-hist__fill tc-fill-db" style={{ height: b.traces ? `max(2px, ${b.share * 100}%)` : 0 }} />
                </span>
                <span className="tc-hist__label">{formatLatency(b.min)}</span>
              </Link>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** The stored traces of the window, latest (or slowest) first; a row opens the trace. Above them, their durations. */
function TraceList({ project, query: q, params, list, histogram }: { project: string; query: TracesQuery; params: SearchParams; list: Traces | null; histogram: TraceHistogram | null }) {
  const scope = scopeText(q);
  const filtered = hasListFilter(q);
  if (list === null) return <ErrorState text="Traces couldn’t be loaded just now." href={tracesHref(project, q)} />;
  if (list.total === 0) {
    return (
      <>
        <DurationHistogram project={project} query={q} histogram={histogram} />
        <p className="tr-empty" role="status">
          {filtered ? `No traces match these filters in ${scope}.` : `No traces were stored in ${scope}. A trace is kept when a request is sampled, fails or is slow; the SDK reports them once tracing is on.`}
        </p>
      </>
    );
  }
  const per = parsePage(params).per;
  return (
    <>
      <DurationHistogram project={project} query={q} histogram={histogram} />
      <section className="tr-sec tr-sec--table" aria-label="Traces">
      <div className="tr-sec__head">
        <h2>Traces</h2>
        <span className="tr-sec__meta">
          {formatCount(list.total)} stored in {scope}, {q.sort === "slowest" ? "slowest" : "latest"} first
        </span>
      </div>
      <p className="ai-note tc-note">{SAMPLED_NOTE}</p>
      <div className="tr-tablewrap">
        <div className="tr-scroll">
          <table className="tr-table ai-table tc-table" aria-label="Traces">
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Trace</th>
                <th scope="col">Consumer</th>
                <th scope="col">Time in dependencies</th>
                <th scope="col" className="tr-num">
                  Spans
                </th>
                <th scope="col" className="tr-num">
                  Duration
                </th>
              </tr>
            </thead>
            <tbody>
              {list.traces.map((t) => {
                const spent = traceBreakdown(t, formatLatency);
                const badge = traceBadge(t);
                return (
                  <tr key={t.trace_id} className="tr-row">
                    <td>
                      <Link className="tr-ep__link" href={traceHref(project, t.trace_id)} prefetch={false}>
                        <CallTime at={t.start} />
                      </Link>
                    </td>
                    <td>
                      {badge ? (
                        <span className={`tc-kind tc-kind--${t.kind}`} title={badge.title}>
                          {badge.label}
                        </span>
                      ) : null}
                      {t.path || t.job_name ? <code>{traceName(t)}</code> : <span>{traceName(t)}</span>}
                      {t.errors ? (
                        <span className="ai-failed">
                          {" "}
                          {t.errors} failed {t.errors === 1 ? "span" : "spans"}
                        </span>
                      ) : null}
                      {t.services.length > 1 ? <span className="tr-muted"> · {t.services.length} services</span> : null}
                    </td>
                    <td className={t.consumer_id ? undefined : "tr-muted"}>{t.consumer_id || "–"}</td>
                    <td className={spent ? undefined : "tr-muted"}>{spent || "–"}</td>
                    <td className="tr-num">{formatCount(t.spans)}</td>
                    <td className="tr-num" title={t.has_root ? undefined : "The trace’s first span was not stored; this is from its first stored span to its last."}>
                      {t.has_root ? "" : "≥ "}
                      {formatLatency(t.duration_ms)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {list.total > pageable(list.total, per) ? <p className="tr-fnote ai-more">The pages reach the first {formatCount(MAX_TRACE_OFFSET + per)} traces; narrow the time range or the filters for the rest.</p> : null}
      <Pagination pathname={projectHref(project, "traces")} params={params} total={pageable(list.total, per)} label="Traces pages" always className="tr-pg" />
      </section>
    </>
  );
}

/**
 * What the window's requests call, by summed time. Exact: the SDK counts every call on every
 * request, sampled or not. First where the time goes, then the dependencies; a row opens one
 * dependency: its chart, the endpoints and consumers that call it, and its stored calls.
 */
function DependenciesTab({ project, query: q, data }: { project: string; query: TracesQuery; data: DependenciesData }) {
  const { deps, latency, time, apps, examples } = data;
  const scope = scopeText(q);
  if (deps === null) return <ErrorState text="Dependencies couldn’t be loaded just now." href={tracesHref(project, q)} />;
  const open = q.dep ? parseDepKey(q.dep) : null;
  const breakdown = (
    <>
      <TimeBreakdown query={q} time={time} />
      {apps && apps.apps.length > 1 ? <AppShares project={project} query={q} apps={apps} /> : null}
    </>
  );
  if (!deps.dependencies.length) {
    return (
      <>
        {breakdown}
        <p className="tr-empty" role="status">
          {q.kind ? `No ${KIND_LABEL[q.kind].toLowerCase()} calls` : "No database, HTTP, cache or queue calls"} were reported by {formatCount(deps.requests)} {deps.requests === 1 ? "request" : "requests"} in {scope}. An SDK with dependency
          summaries reports them on every request.
        </p>
      </>
    );
  }
  return (
    <>
      {breakdown}
      <ul className="tc-kinds" aria-label="Time by kind">
        {deps.kinds.map((k) => (
          <li key={k.kind}>
            <span className="tc-kinds__label">{KIND_LABEL[k.kind]}</span>
            <span className="tc-kinds__value">{formatLatency(k.total_ms)}</span>
            <span className="tc-kinds__meta">
              {formatCount(k.calls)} {k.calls === 1 ? "call" : "calls"}
              {k.errors ? ` · ${formatCount(k.errors)} failed` : ""}
              {deps.request_ms > 0 ? ` · ${shareText(k.total_ms / deps.request_ms)} of request time` : ""}
            </span>
          </li>
        ))}
      </ul>
      <section className="tr-sec tr-sec--table" aria-label="Dependencies">
        <div className="tr-sec__head">
          <h2>Dependencies</h2>
          <span className="tr-sec__meta">
            Called by {formatCount(deps.requests)} {deps.requests === 1 ? "request" : "requests"} in {scope}, most time first
          </span>
        </div>
        <div className="tr-tablewrap">
          <div className="tr-scroll">
            <table className="tr-table ai-table tc-table" aria-label="Dependencies">
              <thead>
                <tr>
                  <th scope="col">Dependency</th>
                  <th scope="col">Kind</th>
                  <th scope="col" className="tr-num">
                    Calls
                  </th>
                  <th scope="col" className="tr-num">
                    Per request
                  </th>
                  <th scope="col" className="tr-num">
                    Avg
                  </th>
                  <th scope="col" className="tr-num">
                    Max
                  </th>
                  <th scope="col" className="tr-num">
                    Total
                  </th>
                  <th scope="col" className="tr-num">
                    Of request time
                  </th>
                  <th scope="col" className="tr-num" title={PER_CALL_TITLE}>
                    p50
                  </th>
                  <th scope="col" className="tr-num" title={PER_CALL_TITLE}>
                    p95
                  </th>
                  <th scope="col" className="tr-num" title={PER_CALL_TITLE}>
                    p99
                  </th>
                </tr>
              </thead>
              <tbody>
                {joinLatency(deps.dependencies, latency).map(({ dep: d, latency: l }) => {
                  const key = depKey(d);
                  const on = q.dep === key;
                  return (
                    <tr key={key} className={`tr-row${on ? " is-open" : ""}`}>
                      <td>
                        <Link className="tr-ep__link" href={tracesHref(project, { ...q, dep: on ? "" : key })} scroll={false} prefetch={false} aria-current={on ? "true" : undefined}>
                          <code>{depName(d)}</code>
                        </Link>
                        {d.errors ? <span className="ai-failed"> {formatCount(d.errors)} failed</span> : null}
                      </td>
                      <td className="tr-muted">{KIND_LABEL[d.kind]}</td>
                      <td className="tr-num">{formatCount(d.calls)}</td>
                      <td className="tr-num">
                        {perRequestText(d.calls_per_request)}
                        {isNPlusOne(d) ? (
                          <span className="tc-n1" title={`${N_PLUS_ONE} or more calls per request: often a query in a loop (N+1).`}>
                            N+1?
                          </span>
                        ) : null}
                      </td>
                      <td className="tr-num">{formatLatency(d.avg_ms)}</td>
                      <td className="tr-num">{formatLatency(d.max_ms)}</td>
                      <td className="tr-num">{formatLatency(d.total_ms)}</td>
                      <td className="tr-num">{shareText(d.share_of_request_ms)}</td>
                      <td className={l ? "tr-num" : "tr-num tr-muted"}>{l ? formatLatency(l.p50_ms) : "–"}</td>
                      <td className={l ? "tr-num" : "tr-num tr-muted"}>
                        {l ? formatLatency(l.p95_ms) : "–"}
                        {l ? <EstimateMark estimate={l} /> : null}
                      </td>
                      <td className={l ? "tr-num" : "tr-num tr-muted"}>{l ? formatLatency(l.p99_ms) : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        {deps.more ? <p className="tr-fnote ai-more">{formatCount(deps.more)} more with less time are not listed; narrow the kind or the endpoint to see them.</p> : null}
      </section>
      {open ? <DependencyDetail project={project} query={q} open={open} data={data} /> : null}
      {open ? <OutboundStatus project={project} query={q} open={open} /> : null}
      {open ? (
        <section className="tr-sec tr-sec--table" aria-label="Stored calls">
          <div className="tr-sec__head">
            <h2>
              Slowest stored calls of <code>{depName(open)}</code>
            </h2>
            <span className="tr-sec__meta">Examples from kept traces, not every call</span>
            <span className="tc-links">
              <Link href={tracesHref(project, { ...q, tab: "traces", dep: "", depKind: open.kind, depSystem: open.system, depTarget: open.target })} prefetch={false}>
                Traces that call it
              </Link>
            </span>
          </div>
          {examples === null || examples === undefined ? (
            <ErrorState text="Its calls couldn’t be loaded just now." href={tracesHref(project, q)} />
          ) : !examples.spans.length ? (
            <p className="tr-empty" role="status">
              No call of it is in a stored trace in {scope}. Spans are kept for sampled, failed and slow requests.
            </p>
          ) : (
            <div className="tr-tablewrap">
              <div className="tr-scroll">
                <table className="tr-table ai-table tc-table" aria-label="Stored calls">
                  <thead>
                    <tr>
                      <th scope="col">Started</th>
                      <th scope="col">Call</th>
                      <th scope="col">Made by</th>
                      <th scope="col" className="tr-num">
                        Duration
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {examples.spans.map((s) => (
                      <tr key={`${s.trace_id}:${s.span_id}`} className="tr-row">
                        <td>
                          <Link className="tr-ep__link" href={traceHref(project, s.trace_id)} prefetch={false}>
                            <CallTime at={s.start} />
                          </Link>
                        </td>
                        <td>
                          <code>{s.name}</code>
                          {s.status === "error" ? <span className="ai-failed"> failed</span> : null}
                        </td>
                        <td className={s.path ? undefined : "tr-muted"}>{s.path ? `${s.method} ${s.path}`.trim() : "–"}</td>
                        <td className="tr-num">{formatLatency(s.duration_ms)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      ) : null}
    </>
  );
}

/** What the per-call percentile columns are, for their headers. */
const PER_CALL_TITLE = "Duration of one call, estimated from stored spans. A dash means no call of it is in a stored trace.";

/**
 * Where the stored spans' time goes, by span name (ADR 0018): one row per service, kind and name
 * with how often it is estimated to have run and how long it took. Every number is an estimate
 * from stored spans, each weighed by the calls it stands for; the count carries its reliability
 * marker. A row opens the span search for its name.
 */
function SpansTab({ project, query: q, stats }: { project: string; query: TracesQuery; stats: SpanStats | null }) {
  const scope = scopeText(q);
  const order = SPAN_SORTS.find((s) => s.sort === q.spanSort)?.meta ?? SPAN_SORTS[0].meta;
  const form = (
    <form className="tc-search" action={projectHref(project, "traces")} method="get" role="search" aria-label="Filter spans by name">
      {spanQueryFields(project, q).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <label className="exf-search">
        <input type="search" name="q" defaultValue={q.spanQuery} maxLength={256} autoComplete="off" placeholder="Filter by span name, e.g. SELECT orders" aria-label="Span name" />
      </label>
      <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm">
        Filter spans
      </button>
    </form>
  );
  if (stats === null) {
    return (
      <>
        {form}
        <ErrorState text="Spans couldn’t be loaded just now." href={tracesHref(project, q)} />
      </>
    );
  }
  if (!stats.spans.length) {
    return (
      <>
        {form}
        <p className="tr-empty" role="status">
          {hasSpanFilter(q) ? `No stored span matches these filters in ${scope}.` : `No spans were stored in ${scope}. Spans are kept for sampled, failed and slow requests; the SDK reports them once tracing is on.`}
        </p>
      </>
    );
  }
  return (
    <>
      {form}
      <section className="tr-sec tr-sec--table" aria-label="Spans">
        <div className="tr-sec__head">
          <h2>Spans</h2>
          <span className="tr-sec__meta">
            {stats.more ? `The first ${formatCount(stats.spans.length)}` : formatCount(stats.spans.length)} span {stats.spans.length === 1 ? "name" : "names"} in {scope}, {order}
          </span>
        </div>
        <p className="ai-note tc-note">{SPAN_STATS_NOTE}</p>
        <div className="tr-tablewrap">
          <div className="tr-scroll">
            <table className="tr-table ai-table tc-table" aria-label="Spans">
              <thead>
                <tr>
                  <th scope="col">Span</th>
                  <th scope="col" className="tr-num">
                    Count
                  </th>
                  <th scope="col" className="tr-num">
                    Total time
                  </th>
                  <th scope="col" className="tr-num">
                    Avg
                  </th>
                  <th scope="col" className="tr-num">
                    p50
                  </th>
                  <th scope="col" className="tr-num">
                    p95
                  </th>
                  <th scope="col" className="tr-num">
                    Error rate
                  </th>
                </tr>
              </thead>
              <tbody>
                {stats.spans.map((s) => {
                  const href = spanTracesHref(project, q, s);
                  const name = <code>{s.name || "(no name)"}</code>;
                  return (
                    <tr key={`${s.service_name}|${s.kind}|${s.name}`} className="tr-row">
                      <td>
                        {href ? (
                          <Link className="tr-ep__link" href={href} prefetch={false} title="Find the traces with this span">
                            {name}
                          </Link>
                        ) : (
                          name
                        )}
                        {s.service_name || s.kind ? <span className="tr-muted"> · {[s.service_name, s.kind].filter(Boolean).join(" · ")}</span> : null}
                      </td>
                      <td className="tr-num">
                        {estimateText(s.estimated_count, s)}
                        <EstimateMark estimate={s} />
                      </td>
                      <td className="tr-num">{formatLatency(s.estimated_total_ms)}</td>
                      <td className="tr-num">{formatLatency(s.avg_ms)}</td>
                      <td className="tr-num">{formatLatency(s.p50_ms)}</td>
                      <td className="tr-num">{formatLatency(s.p95_ms)}</td>
                      <td className="tr-num">{s.error_rate > 0 ? <span className="ai-failed">{shareText(s.error_rate)}</span> : "0%"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        {stats.more ? <p className="tr-fnote ai-more">More span names match than are listed. Narrow the name, the kind or the time range to reach them.</p> : null}
      </section>
    </>
  );
}

/**
 * Where the response time of the scope's requests went: app code, database, outbound HTTP and the
 * rest, as shares of the window and stacked over time. Nothing is drawn when no dependency or AI
 * time was counted: the whole time would read as app code, which an SDK without summaries cannot say.
 */
function TimeBreakdown({ query: q, time }: { query: TracesQuery; time: DependencyTimeseries | null }) {
  if (time === null) {
    return (
      <p className="tr-empty" role="status">
        The time breakdown couldn’t be loaded just now.
      </p>
    );
  }
  const t = time.totals;
  if (!hasBreakdown(t)) return null;
  const endpoint = q.method || q.path ? `${q.method} ${q.path}`.trim() : "";
  return (
    <section className="tr-sec tc-time" aria-label="Where the time goes">
      <div className="tr-sec__head">
        <h2>Where the time goes</h2>
        <span className="tr-sec__meta">
          {formatLatency(t.request_ms)} of response time over {formatCount(t.requests)} {t.requests === 1 ? "request" : "requests"}
          {endpoint ? ` to ${endpoint}` : ""} in {scopeText(q)}
        </span>
      </div>
      <ul className="tc-shares" aria-label="Share of response time">
        {timeShares(t).map((s) => (
          <li key={s.key}>
            <span className={`tr-swatch ${s.className}`} aria-hidden="true" />
            {s.label}
            <strong>{shareText(s.share)}</strong>
            {formatLatency(s.ms)}
          </li>
        ))}
      </ul>
      <TimeSplitChart points={time.points} range={time.range} parts={shownParts(t)} />
      <p className="tr-fnote ai-more">App code is the response time left after the dependencies{t.ai_ms > 0 ? " and AI calls" : ""}. Calls that run in parallel can add up to more than the response time.</p>
    </section>
  );
}

/** Each app's time in dependencies, for a project with more than one app. A row scopes the page to the app. */
function AppShares({ project, query: q, apps }: { project: string; query: TracesQuery; apps: DependencyApps }) {
  return (
    <section className="tr-sec tr-sec--table" aria-label="Apps">
      <div className="tr-sec__head">
        <h2>Apps</h2>
        <span className="tr-sec__meta">Time in dependencies per app, most first</span>
      </div>
      <div className="tr-tablewrap">
        <div className="tr-scroll">
          <table className="tr-table ai-table tc-table" aria-label="Apps">
            <thead>
              <tr>
                <th scope="col">App</th>
                <th scope="col" className="tr-num">
                  Requests
                </th>
                <th scope="col" className="tr-num">
                  Response time
                </th>
                <th scope="col" className="tr-num">
                  Database
                </th>
                <th scope="col" className="tr-num">
                  Outbound HTTP
                </th>
                <th scope="col" className="tr-num">
                  Other
                </th>
                <th scope="col" className="tr-num">
                  In dependencies
                </th>
              </tr>
            </thead>
            <tbody>
              {apps.apps.map((a) => (
                <tr key={a.app_id} className="tr-row">
                  <td>
                    <Link className="tr-ep__link" href={tracesHref(project, { ...q, app: a.app_id, dep: "" })} scroll={false} prefetch={false}>
                      {a.name || a.slug}
                    </Link>
                  </td>
                  <td className="tr-num">{formatCount(a.requests)}</td>
                  <td className="tr-num">{formatLatency(a.request_ms)}</td>
                  <td className="tr-num">{formatLatency(a.db_ms)}</td>
                  <td className="tr-num">{formatLatency(a.http_ms)}</td>
                  <td className="tr-num">{formatLatency(a.other_ms)}</td>
                  <td className="tr-num">{shareText(a.share_of_request_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

/**
 * The open dependency: its calls and time over the window, then the endpoints and the consumers
 * that call it. Exact numbers; the stored example calls follow it.
 */
function DependencyDetail({ project, query: q, open, data }: { project: string; query: TracesQuery; open: Pick<DependencyRow, "kind" | "system" | "target" | "operation">; data: DependenciesData }) {
  const { time, callers, consumers } = data;
  const scope = scopeText(q);
  const http = open.kind === "http";
  const failed = (calls: number, errors: number) => (errors ? `${formatCount(errors)} (${shareText(failureShare(calls, errors))})` : "0");
  const t = time?.totals;
  return (
    <>
      <section className="tr-sec" aria-label="Dependency over time">
        <div className="tr-sec__head">
          <h2>
            <code>{depName(open)}</code> over time
          </h2>
          {t && t.calls > 0 ? (
            <span className="tr-sec__meta">
              {formatCount(t.calls)} {t.calls === 1 ? "call" : "calls"}, {formatLatency(t.total_ms)} in {scope}
              {http ? ` · ${shareText(failureShare(t.calls, t.errors))} of calls failed` : t.errors ? ` · ${formatCount(t.errors)} failed` : ""}
            </span>
          ) : null}
        </div>
        {!time ? (
          <ErrorState text="Its chart couldn’t be loaded just now." href={tracesHref(project, q)} />
        ) : time.totals.calls === 0 ? (
          <p className="tr-empty" role="status">
            No call of it was counted in {scope}.
          </p>
        ) : (
          <DependencyCallsChart points={time.points} range={time.range} />
        )}
      </section>
      <section className="tr-sec tr-sec--table" aria-label="Endpoints that call it">
        <div className="tr-sec__head">
          <h2>Endpoints that call it</h2>
          <span className="tr-sec__meta">Most time in it first</span>
        </div>
        {callers === null || callers === undefined ? (
          <ErrorState text="Its endpoints couldn’t be loaded just now." href={tracesHref(project, q)} />
        ) : !callers.endpoints.length ? (
          <p className="tr-empty" role="status">
            No endpoint called it in {scope}.
          </p>
        ) : (
          <div className="tr-tablewrap">
            <div className="tr-scroll">
              <table className="tr-table ai-table tc-table" aria-label="Endpoints that call it">
                <thead>
                  <tr>
                    <th scope="col">Endpoint</th>
                    <th scope="col" className="tr-num">
                      Requests
                    </th>
                    <th scope="col" className="tr-num">
                      Calls
                    </th>
                    <th scope="col" className="tr-num">
                      Per request
                    </th>
                    <th scope="col" className="tr-num">
                      {http ? "Failures" : "Failed"}
                    </th>
                    <th scope="col" className="tr-num">
                      Time
                    </th>
                    <th scope="col" className="tr-num">
                      Of endpoint time
                    </th>
                    <th scope="col" aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {callers.endpoints.map((e) => {
                    const scoped = q.method.toUpperCase() === e.method && q.path === e.path;
                    return (
                      <tr key={`${e.method} ${e.path}`} className="tr-row">
                        <td>
                          <code>{`${e.method} ${e.path}`.trim()}</code>
                        </td>
                        <td className="tr-num" title={`${formatCount(e.calling_requests)} of them called it`}>
                          {formatCount(e.requests)}
                        </td>
                        <td className="tr-num">{formatCount(e.calls)}</td>
                        <td className="tr-num">{perRequestText(e.calls_per_request)}</td>
                        <td className="tr-num">{http ? (e.errors ? shareText(failureShare(e.calls, e.errors)) : "0%") : failed(e.calls, e.errors)}</td>
                        <td className="tr-num">{formatLatency(e.total_ms)}</td>
                        <td className="tr-num">{shareText(e.share_of_request_ms)}</td>
                        <td className="tc-links">
                          <Link href={tracesHref(project, { ...q, tab: "traces", method: e.method, path: e.path, dep: "" })} prefetch={false}>
                            Traces
                          </Link>
                          {scoped ? null : (
                            <>
                              {" · "}
                              <Link href={tracesHref(project, { ...q, method: e.method, path: e.path })} scroll={false} prefetch={false}>
                                Dependencies
                              </Link>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {callers?.more ? <p className="tr-fnote ai-more">{formatCount(callers.more)} more with less time in it are not listed.</p> : null}
      </section>
      {consumers?.consumers.length ? (
        <section className="tr-sec tr-sec--table" aria-label="Consumers that trigger it">
          <div className="tr-sec__head">
            <h2>Consumers that trigger it</h2>
            <span className="tr-sec__meta">Identified consumers, most time in it first</span>
          </div>
          <div className="tr-tablewrap">
            <div className="tr-scroll">
              <table className="tr-table ai-table tc-table" aria-label="Consumers that trigger it">
                <thead>
                  <tr>
                    <th scope="col">Consumer</th>
                    <th scope="col" className="tr-num">
                      Requests
                    </th>
                    <th scope="col" className="tr-num">
                      Calls
                    </th>
                    <th scope="col" className="tr-num">
                      {http ? "Failures" : "Failed"}
                    </th>
                    <th scope="col" className="tr-num">
                      Time
                    </th>
                    <th scope="col" className="tr-num">
                      Per request
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {consumers.consumers.map((c) => (
                    <tr key={c.consumer_id} className="tr-row">
                      <td>
                        <Link className="tr-ep__link" href={tracesHref(project, { ...q, tab: "traces", consumer: c.consumer_id, dep: "" })} prefetch={false}>
                          {c.consumer_name || c.consumer_id}
                        </Link>
                      </td>
                      <td className="tr-num" title={`${formatCount(c.calling_requests)} of them called it`}>
                        {formatCount(c.requests)}
                      </td>
                      <td className="tr-num">{formatCount(c.calls)}</td>
                      <td className="tr-num">{http ? (c.errors ? shareText(failureShare(c.calls, c.errors)) : "0%") : failed(c.calls, c.errors)}</td>
                      <td className="tr-num">{formatLatency(c.total_ms)}</td>
                      <td className="tr-num">{c.total_ms_per_request === null ? "–" : formatLatency(c.total_ms_per_request)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {consumers.more ? <p className="tr-fnote ai-more">{formatCount(consumers.more)} more with less time in it are not listed.</p> : null}
        </section>
      ) : null}
    </>
  );
}
