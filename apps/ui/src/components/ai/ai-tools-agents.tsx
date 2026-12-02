import Link from "next/link";
import { type AiQuery, agentHasSessions, aiHref, failureText, sessionsHref, toolHasSessions } from "@/lib/ai-view";
import { formatCount } from "@/lib/consumers";
import type { AiSpend, AiToolsAgents } from "@/lib/identity";
import { spendCell } from "@/lib/llm-calls";
import { formatLatency, scopeText } from "@/lib/traffic";
import { ErrorState } from "../states";

/**
 * The Tools & agents tab (ADR 0011, P7.7): the agents frameworks reported in the range with their
 * runs, model calls, tool calls, spend and failures, and the tools their tool spans ran with
 * failures and duration. An agent opens the Sessions it ran in, a tool the Sessions that asked for it.
 */
export function AiToolsAgentsView({ project, query: q, data }: { project: string; query: AiQuery; data: AiToolsAgents | null }) {
  if (data === null) return <ErrorState text="AI tools and agents couldn’t be loaded just now." href={aiHref(project, q)} />;
  const scope = scopeText(q);
  if (data.agents.length === 0 && data.tools.length === 0) {
    return (
      <p className="tr-empty" role="status">
        No agent or tool spans in {scope}.
      </p>
    );
  }
  const total = data.agents.reduce<AiSpend>(
    (t, a) => ({ calls: t.calls + a.calls, cost_nusd: t.cost_nusd + a.cost_nusd, unpriced_calls: t.unpriced_calls + a.unpriced_calls, input_tokens: 0, output_tokens: 0 }),
    { calls: 0, cost_nusd: 0, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 },
  );
  const latency = (ms: number | null) => (ms === null ? "–" : formatLatency(ms));
  return (
    <>
      <section className="tr-sec tr-sec--table" aria-label="Agents">
        <div className="tr-sec__head">
          <h2>Agents</h2>
          <span className="tr-sec__meta">by spend in {scope}; an agent with model calls opens its sessions</span>
        </div>
        {data.agents.length === 0 ? (
          <p className="tr-empty" role="status">
            No agent spans in {scope}.
          </p>
        ) : (
          <div className="tr-tablewrap">
            <div className="tr-scroll">
              <table className="tr-table ai-table ai-agents" aria-label="Agents">
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col" className="tr-num">
                      Runs
                    </th>
                    <th scope="col" className="tr-num">
                      Model calls
                    </th>
                    <th scope="col" className="tr-num">
                      Tool calls
                    </th>
                    <th scope="col" className="tr-num">
                      Failed runs
                    </th>
                    <th scope="col" className="tr-num">
                      Spend
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.agents.map((a) => {
                    const cell = spendCell(a, total);
                    return (
                      <tr key={a.name}>
                        <td>
                          {agentHasSessions(a) ? (
                            <Link href={sessionsHref(project, q, { agent: a.name, tool: "", session: "" })} scroll={false} prefetch={false}>
                              <code>{a.name}</code>
                            </Link>
                          ) : (
                            <code>{a.name}</code>
                          )}
                        </td>
                        <td className="tr-num">{formatCount(a.runs)}</td>
                        <td className="tr-num">{formatCount(a.calls)}</td>
                        <td className="tr-num">{formatCount(a.tool_calls)}</td>
                        <td className={`tr-num${a.failed_runs ? " tr-5xx" : " tr-muted"}`}>
                          {failureText(a.failed_runs, a.runs)}
                          {a.failed_calls ? (
                            <span className="ai-unpriced">
                              {formatCount(a.failed_calls)} failed model {a.failed_calls === 1 ? "call" : "calls"}
                            </span>
                          ) : null}
                        </td>
                        <td className="tr-num" title={cell.title}>
                          {cell.text}
                          {cell.share ? <span className="ai-share"> ({cell.share})</span> : null}
                          {cell.unpriced ? <span className="ai-unpriced">{cell.unpriced}</span> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
      <section className="tr-sec tr-sec--table" aria-label="Tools">
        <div className="tr-sec__head">
          <h2>Tools</h2>
          <span className="tr-sec__meta">from tool spans in {scope}; a tool a model asked for by name opens those sessions</span>
        </div>
        {data.tools.length === 0 ? (
          <p className="tr-empty" role="status">
            No tool spans in {scope}.
          </p>
        ) : (
          <div className="tr-tablewrap">
            <div className="tr-scroll">
              <table className="tr-table ai-table ai-toolstats" aria-label="Tools">
                <thead>
                  <tr>
                    <th scope="col">Tool</th>
                    <th scope="col">Agents</th>
                    <th scope="col" className="tr-num">
                      Calls
                    </th>
                    <th scope="col" className="tr-num">
                      Failed
                    </th>
                    <th scope="col" className="tr-num">
                      p95
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.tools.map((t) => (
                    <tr key={t.name}>
                      <td>
                        {toolHasSessions(t) ? (
                          <Link href={sessionsHref(project, q, { tool: t.name, agent: "", session: "" })} scroll={false} prefetch={false}>
                            <code>{t.name}</code>
                          </Link>
                        ) : (
                          <code>{t.name}</code>
                        )}
                      </td>
                      <td className="tr-muted">{t.agents.length ? t.agents.join(", ") : "–"}</td>
                      <td className="tr-num">{formatCount(t.calls)}</td>
                      <td className={`tr-num${t.failures ? " tr-5xx" : " tr-muted"}`}>{failureText(t.failures, t.calls)}</td>
                      <td className="tr-num">
                        {latency(t.p95_ms)}
                        {t.p50_ms !== null ? <span className="ai-unpriced">p50 {formatLatency(t.p50_ms)}</span> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
