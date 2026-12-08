import Link from "next/link";
import { type AiQuery, type CallDrawer, MAX_CALL_OFFSET, aiHref, callsHref, filterChips, madeBy, pageableCalls, unlinkedNote } from "@/lib/ai-view";
import { consumerLabel, consumersHref, formatCount } from "@/lib/consumers";
import { exploreHrefFor } from "@/lib/explore";
import type { AiCalls } from "@/lib/identity";
import { SetPriceLink } from "./set-price";
import { callModel, costText, formatCost, formatTokens, inputTokens, outputTokens } from "@/lib/llm-calls";
import { projectHref } from "@/lib/routes";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { isTraceId, traceHref, tracesHref } from "@/lib/traces";
import { formatLatency, scopeText } from "@/lib/traffic";
import { DrawerHead } from "../consumers/consumers";
import { LlmCallDetail } from "../explore/request-panel";
import { Pagination } from "../pagination/pagination";
import { ErrorState } from "../states";
import { Transcript } from "./transcript";
import { CallTime } from "./when";
import "../consumers/consumers.css";

/**
 * The Calls tab (ADR 0011, P5.3-P5.4): the window's LLM calls, latest first, narrowed by the
 * filters the URL carries (shown as chips; links from the overview and Consumers land here
 * filtered). A row opens the call's drawer, which leads to the request that made it.
 */
export function AiCallsView({
  project,
  query: q,
  params,
  calls,
  drawer,
}: {
  project: string;
  query: AiQuery;
  params: SearchParams;
  calls: AiCalls | null;
  drawer: CallDrawer | null;
}) {
  const chips = filterChips(project, q);
  const scope = scopeText(q);
  return (
    <>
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
      {calls === null ? (
        <ErrorState text="AI calls couldn’t be loaded just now." href={aiHref(project, q)} />
      ) : calls.total === 0 ? (
        <p className="tr-empty" role="status">
          No AI calls {chips.length ? "match these filters " : ""}in {scope}.
        </p>
      ) : (
        <section className="tr-sec tr-sec--table" aria-label="AI calls">
          <div className="tr-sec__head">
            <h2>Calls</h2>
            <span className="tr-sec__meta">
              {formatCount(calls.total)} in {scope}, latest first
            </span>
            <span className="tc-links">
              <Link href={tracesHref(project, { range: q.range, from: q.from, to: q.to, env: q.env, app: q.app, method: q.method, path: q.path, consumer: q.consumer, ai: true })} prefetch={false}>
                Traces with an AI call
              </Link>
            </span>
          </div>
          <div className="tr-tablewrap">
            <div className="tr-scroll">
              <table className="tr-table ai-table ai-calls" aria-label="AI calls">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Model</th>
                    <th scope="col">Made by</th>
                    <th scope="col">User</th>
                    <th scope="col" className="tr-num">
                      Tokens in
                    </th>
                    <th scope="col" className="tr-num">
                      Tokens out
                    </th>
                    <th scope="col" className="tr-num">
                      Duration
                    </th>
                    <th scope="col" className="tr-num">
                      Cost
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {calls.calls.map((c) => (
                    <tr key={c.id} className={`tr-row${q.call === c.id ? " is-open" : ""}`}>
                      <td>
                        <Link className="tr-ep__link" href={aiHref(project, { ...q, call: c.id })} scroll={false} prefetch={false} aria-current={q.call === c.id ? "true" : undefined}>
                          <CallTime at={c.timestamp} />
                        </Link>
                      </td>
                      <td>
                        <code>{callModel(c)}</code> <span className="tr-muted">{c.provider}</span>
                        {c.status === "error" ? <span className="ai-failed"> failed</span> : null}
                      </td>
                      <td className={c.path ? undefined : "tr-muted"}>{madeBy(c)}</td>
                      <td className={c.consumer_id ? undefined : "tr-muted"}>{c.consumer_id ? consumerLabel(c) : "–"}</td>
                      <td className="tr-num">
                        {c.usage_estimated ? "~" : ""}
                        {formatTokens(inputTokens(c.usage))}
                      </td>
                      <td className="tr-num">
                        {c.usage_estimated ? "~" : ""}
                        {formatTokens(outputTokens(c.usage))}
                      </td>
                      <td className="tr-num">{formatLatency(c.duration_ms)}</td>
                      <td className={`tr-num${c.cost_nusd === null ? " tr-muted" : ""}`} title={costText(c)}>
                        {c.cost_nusd === null ? "unpriced" : `${c.usage_estimated ? "~" : ""}${formatCost(c.cost_nusd)}`}
                        {c.cost_nusd === null && c.cost_source === "unpriced" ? (
                          <SetPriceLink project={project} provider={c.provider} model={c.response_model || c.request_model} />
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {calls.total > pageableCalls(calls.total, parsePage(params).per) ? (
            <p className="tr-fnote ai-more">
              The pages reach the latest {formatCount(MAX_CALL_OFFSET + parsePage(params).per)} calls; narrow the time range or the filters for older ones.
            </p>
          ) : null}
          <Pagination pathname={projectHref(project, "ai")} params={params} total={pageableCalls(calls.total, parsePage(params).per)} label="Calls pages" always className="tr-pg" />
        </section>
      )}
      {drawer ? <CallDrawerView project={project} q={q} drawer={drawer} /> : null}
    </>
  );
}

/** A call's drawer (P5.4): what made it and for whom, the request to open (AI → API), and the call itself. */
export function CallDrawerView({ project, q, drawer }: { project: string; q: AiQuery; drawer: CallDrawer }) {
  const close = aiHref(project, { ...q, call: "" });
  if (drawer.kind !== "ok") {
    return (
      <aside className="cs-drawer" aria-label="AI call">
        <DrawerHead close={close}>
          <span className="cs-drawer__title">AI call</span>
        </DrawerHead>
        <div className="cs-drawer__body">
          {drawer.kind === "missing" ? <p className="tr-fnote">This call is no longer kept.</p> : <ErrorState text="The call couldn’t be loaded just now." href={aiHref(project, q)} />}
        </div>
      </aside>
    );
  }
  const { call: c, request_id: requestId } = drawer.detail;
  const note = unlinkedNote(c, requestId !== "");
  const scope = { range: q.range, env: c.environment, app: c.app_id, from: q.from, to: q.to };
  const request = requestId ? `${exploreHrefFor(project, { ...scope, method: c.method, path: c.path })}&request=${encodeURIComponent(requestId)}` : "";
  return (
    <aside className="cs-drawer" aria-label="AI call">
      <DrawerHead close={close}>
        <span className="cs-drawer__who">
          <span className="cs-drawer__title">
            <code>{callModel(c)}</code>
          </span>
          <span className="cs-drawer__sub">
            {c.provider} · <CallTime at={c.timestamp} />
          </span>
        </span>
      </DrawerHead>
      <div className="cs-drawer__body">
        <dl className="ai-made">
          <div>
            <dt>Made by</dt>
            <dd>
              {c.path ? (
                <Link href={callsHref(project, q, { method: c.method, path: c.path })} scroll={false} prefetch={false}>
                  {madeBy(c)}
                </Link>
              ) : (
                madeBy(c)
              )}
            </dd>
          </div>
          {c.consumer_id ? (
            <div>
              <dt>User</dt>
              <dd>
                <Link href={consumersHref(project, { range: q.range, env: q.env, app: q.app, from: q.from, to: q.to, consumer: c.consumer_id })} prefetch={false}>
                  {consumerLabel(c)}
                </Link>
              </dd>
            </div>
          ) : null}
          <div>
            <dt>Environment</dt>
            <dd>{c.environment}</dd>
          </div>
        </dl>
        {request ? (
          <a className="ai-open" href={request}>
            Open the request that made this call
          </a>
        ) : null}
        {isTraceId(c.trace_id) ? (
          <Link className="ai-open" href={traceHref(project, c.trace_id)} prefetch={false}>
            Open the trace this call ran in
          </Link>
        ) : null}
        {note ? <p className="tr-fnote">{note}</p> : null}
        <section className="ai-tx__sec" aria-labelledby="ai-tx-h">
          <h3 id="ai-tx-h" className="cs-drawer__h">
            Messages
          </h3>
          <Transcript content={drawer.detail.content} />
        </section>
        <LlmCallDetail call={c} />
      </div>
    </aside>
  );
}
