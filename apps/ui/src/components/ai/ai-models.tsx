import Link from "next/link";
import { type AiQuery, aiHref, callsHref } from "@/lib/ai-view";
import { formatCount } from "@/lib/consumers";
import type { AiModels, AiSpend } from "@/lib/identity";
import { formatTokens, spendCell } from "@/lib/llm-calls";
import { SetPriceLink } from "./set-price";
import { endpointHref, formatLatency, scopeText } from "@/lib/traffic";
import { ErrorState } from "../states";

/**
 * The Models tab (ADR 0011, P5.5): every model called in the range with its spend, tokens,
 * failures and latency. A model opens to the endpoints that call it most (each opens its
 * requests in Explore), and its calls open on the Calls tab.
 */
export function AiModelsView({ project, query: q, models }: { project: string; query: AiQuery; models: AiModels | null }) {
  if (models === null) return <ErrorState text="AI models couldn’t be loaded just now." href={aiHref(project, q)} />;
  const scope = scopeText(q);
  if (models.models.length === 0) {
    return (
      <p className="tr-empty" role="status">
        No AI calls in {scope}.
      </p>
    );
  }
  const total = models.models.reduce<AiSpend>(
    (t, m) => ({ calls: t.calls + m.calls, cost_nusd: t.cost_nusd + m.cost_nusd, unpriced_calls: t.unpriced_calls + m.unpriced_calls, input_tokens: 0, output_tokens: 0 }),
    { calls: 0, cost_nusd: 0, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 },
  );
  const latency = (ms: number | null) => (ms === null ? "–" : formatLatency(ms));
  return (
    <section className="tr-sec tr-sec--table" aria-label="Models">
      <div className="tr-sec__head">
        <h2>Models</h2>
        <span className="tr-sec__meta">by cost in {scope}; open one for the endpoints that call it</span>
      </div>
      <div className="tr-tablewrap">
        <div className="tr-scroll">
          <table className="tr-table ai-table ai-models" aria-label="Models">
            <thead>
              <tr>
                <th scope="col">Model</th>
                <th scope="col" className="tr-num">
                  Calls
                </th>
                <th scope="col" className="tr-num">
                  Tokens in
                </th>
                <th scope="col" className="tr-num">
                  Tokens out
                </th>
                <th scope="col" className="tr-num">
                  Failed
                </th>
                <th scope="col" className="tr-num">
                  p50
                </th>
                <th scope="col" className="tr-num">
                  p95
                </th>
                <th scope="col" className="tr-num">
                  First token p95
                </th>
                <th scope="col" className="tr-num">
                  Spend
                </th>
              </tr>
            </thead>
            {models.models.map((m) => {
              const cell = spendCell(m, total);
              return (
                <tbody key={`${m.provider}/${m.model}`}>
                  <tr>
                    <td>
                      <details className="ai-model">
                        <summary>
                          <code>{m.model}</code> <span className="tr-muted">{m.provider}</span>
                        </summary>
                        <ul className="ai-model__eps">
                          {m.endpoints.map((e) => (
                            <li key={`${e.method} ${e.path}`}>
                              <a href={endpointHref(project, e, { range: q.range, env: q.env, app: q.app, from: q.from, to: q.to })}>
                                <span className="tr-muted">{e.method.toUpperCase()}</span> {e.path}
                              </a>
                              <span className="tr-muted">
                                {formatCount(e.calls)} {e.calls === 1 ? "call" : "calls"}, {spendCell(e, m).text}
                              </span>
                            </li>
                          ))}
                          {m.unlinked.calls ? (
                            <li>
                              <span className="tr-muted">Outside a request</span>
                              <span className="tr-muted">
                                {formatCount(m.unlinked.calls)} {m.unlinked.calls === 1 ? "call" : "calls"}, {spendCell(m.unlinked, m).text}
                              </span>
                            </li>
                          ) : null}
                          <li>
                            <Link href={callsHref(project, q, { model: m.model, provider: m.provider })} scroll={false} prefetch={false}>
                              All {m.model} calls
                            </Link>
                          </li>
                        </ul>
                      </details>
                    </td>
                    <td className="tr-num">{formatCount(m.calls)}</td>
                    <td className="tr-num">{formatTokens(m.input_tokens)}</td>
                    <td className="tr-num">{formatTokens(m.output_tokens)}</td>
                    <td className={`tr-num${m.errors ? " tr-5xx" : " tr-muted"}`}>{formatCount(m.errors)}</td>
                    <td className="tr-num">{latency(m.duration_p50_ms)}</td>
                    <td className="tr-num">{latency(m.duration_p95_ms)}</td>
                    <td className="tr-num">{latency(m.ttft_p95_ms)}</td>
                    <td className="tr-num" title={cell.title}>
                      {cell.text}
                      {cell.share ? <span className="ai-share"> ({cell.share})</span> : null}
                      {cell.unpriced ? <span className="ai-unpriced">{cell.unpriced}</span> : null}
                      {m.unpriced_calls > 0 ? <SetPriceLink project={project} provider={m.provider} model={m.model} /> : null}
                    </td>
                  </tr>
                </tbody>
              );
            })}
          </table>
        </div>
      </div>
      {models.more ? (
        <p className="tr-fnote ai-more">
          {formatCount(models.more)} more {models.more === 1 ? "model" : "models"} with less spend are not listed.
        </p>
      ) : null}
    </section>
  );
}
