import Link from "next/link";
import { formatCount } from "@/lib/consumers";
import type { Dependencies, DependencySpans, Traces } from "@/lib/identity";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { projectHref } from "@/lib/routes";
import {
  KIND_LABEL,
  MAX_TRACE_OFFSET,
  N_PLUS_ONE,
  SAMPLED_NOTE,
  type TracesQuery,
  depKey,
  depName,
  filterChips,
  isNPlusOne,
  parseDepKey,
  perRequestText,
  shareText,
  traceBreakdown,
  traceHref,
  traceName,
  tracesHref,
} from "@/lib/traces";
import { formatLatency, scopeText } from "@/lib/traffic";
import { CallTime } from "../ai/when";
import { Pagination } from "../pagination/pagination";
import { ErrorState } from "../states";
import { TracesTabs } from "./tabs";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "../ai/ai.css";
import "./traces.css";

/** What the open tab read: its own answer (null when the API could not answer). */
export type TracesData = { tab: "traces"; list: Traces | null } | { tab: "dependencies"; deps: Dependencies | null; examples: DependencySpans | null | undefined };

/** The Traces view (ADR 0012): its tabs over the page's scope, then the open tab. */
export function TracesView({ project, query: q, params, data }: { project: string; query: TracesQuery; params: SearchParams; data: TracesData }) {
  const chips = filterChips(project, q);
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
      {data.tab === "traces" ? <TraceList project={project} query={q} params={params} list={data.list} /> : <DependenciesTab project={project} query={q} deps={data.deps} examples={data.examples} />}
    </div>
  );
}

const pageable = (total: number, per: number) => Math.min(total, MAX_TRACE_OFFSET + per);

/** The stored traces of the window, latest (or slowest) first; a row opens the trace. */
function TraceList({ project, query: q, params, list }: { project: string; query: TracesQuery; params: SearchParams; list: Traces | null }) {
  const scope = scopeText(q);
  const filtered = Boolean(q.status || q.min || q.consumer || q.method || q.path);
  if (list === null) return <ErrorState text="Traces couldn’t be loaded just now." href={tracesHref(project, q)} />;
  if (list.total === 0) {
    return (
      <p className="tr-empty" role="status">
        {filtered ? `No traces match these filters in ${scope}.` : `No traces were stored in ${scope}. A trace is kept when a request is sampled, fails or is slow; the SDK reports them once tracing is on.`}
      </p>
    );
  }
  const per = parsePage(params).per;
  return (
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
                return (
                  <tr key={t.trace_id} className="tr-row">
                    <td>
                      <Link className="tr-ep__link" href={traceHref(project, t.trace_id)} prefetch={false}>
                        <CallTime at={t.start} />
                      </Link>
                    </td>
                    <td>
                      {t.path ? <code>{traceName(t)}</code> : <span>{traceName(t)}</span>}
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
  );
}

/**
 * What the window's requests call, by summed time. Exact: the SDK counts every call on every
 * request, sampled or not. A row opens the dependency's stored calls, each leading to its trace.
 */
function DependenciesTab({ project, query: q, deps, examples }: { project: string; query: TracesQuery; deps: Dependencies | null; examples: DependencySpans | null | undefined }) {
  const scope = scopeText(q);
  if (deps === null) return <ErrorState text="Dependencies couldn’t be loaded just now." href={tracesHref(project, q)} />;
  if (!deps.dependencies.length) {
    return (
      <p className="tr-empty" role="status">
        {q.kind ? `No ${KIND_LABEL[q.kind].toLowerCase()} calls` : "No database, HTTP, cache or queue calls"} were reported by {formatCount(deps.requests)} {deps.requests === 1 ? "request" : "requests"} in {scope}. An SDK with dependency summaries
        reports them on every request.
      </p>
    );
  }
  const open = q.dep ? parseDepKey(q.dep) : null;
  return (
    <>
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
                </tr>
              </thead>
              <tbody>
                {deps.dependencies.map((d) => {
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
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        {deps.more ? <p className="tr-fnote ai-more">{formatCount(deps.more)} more with less time are not listed; narrow the kind or the endpoint to see them.</p> : null}
      </section>
      {open ? (
        <section className="tr-sec tr-sec--table" aria-label="Stored calls">
          <div className="tr-sec__head">
            <h2>
              Slowest stored calls of <code>{depName(open)}</code>
            </h2>
            <span className="tr-sec__meta">Examples from kept traces, not every call</span>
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
