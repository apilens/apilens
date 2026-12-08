import Link from "next/link";
import { type AiQuery, type CallDrawer, aiHref, barSpan, loopReason, madeBy, retryOf, sessionTitle, sessionsHref, toolLabel, turnTimes } from "@/lib/ai-view";
import { consumerLabel, consumersHref, formatCount } from "@/lib/consumers";
import { exploreHrefFor } from "@/lib/explore";
import type { AiSession, AiSessionStep, AiSessionTurn, AiSessions } from "@/lib/identity";
import { callModel, formatTokens, inputTokens, outputTokens, spendCell } from "@/lib/llm-calls";
import { projectHref } from "@/lib/routes";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { isTraceId, traceHref } from "@/lib/traces";
import { formatLatency, scopeText } from "@/lib/traffic";
import { Pagination } from "../pagination/pagination";
import { CallDrawerView } from "./ai-calls";
import { HiddenContent, Transcript } from "./transcript";
import { messageCount } from "@/lib/llm-content";
import { ErrorState } from "../states";
import { CallTime } from "./when";

/**
 * The Sessions tab (ADR 0011, P5.6): agent work as threads, the way Langfuse, LangSmith and
 * Phoenix show it. The list is one row per conversation (calls tagged with one conversation id)
 * or agent run (a trace that looped); a session opens to its turns, each a thread of model steps
 * with the tools each asked for and the work those tools did before the next step. When an SDK
 * captured them, each step's prompt and reply sit under it, collapsed so the thread stays readable.
 * A conversation's turns are its requests, each with its "Open request" link (P8.7).
 */
export function AiSessionsView({ project, query: q, params, list }: { project: string; query: AiQuery; params: SearchParams; list: AiSessions | null }) {
  if (list === null) return <ErrorState text="AI sessions couldn’t be loaded just now." href={aiHref(project, q)} />;
  const scope = scopeText(q);
  const chips = [
    q.agent ? { label: `Agent ${q.agent}`, href: sessionsHref(project, q, { agent: "" }) } : null,
    q.tool ? { label: `Tool ${q.tool}`, href: sessionsHref(project, q, { tool: "" }) } : null,
    q.consumer ? { label: `User ${q.consumer}`, href: sessionsHref(project, q, { consumer: "" }) } : null,
  ].filter((c) => c !== null);
  return (
    <>
      {chips.length ? (
        <ul className="ai-chips" aria-label="Filters">
          {chips.map((c) => (
            <li key={c.label}>
              <span>{c.label}</span>
              <Link href={c.href} scroll={false} prefetch={false} aria-label={`Remove ${c.label}`}>
                ×
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {list.total === 0 ? (
        <p className="tr-empty" role="status">
          No agent sessions {chips.length ? "match these filters " : ""}in {scope}. A session is a conversation your code names in the SDK (set_conversation in Python, setConversation in TypeScript and Java), or a request whose model calls loop through tools.
        </p>
      ) : (
        <section className="tr-sec tr-sec--table" aria-label="AI sessions">
          <div className="tr-sec__head">
            <h2>Sessions</h2>
            <span className="tr-sec__meta">
              {formatCount(list.total)} in {scope}, latest activity first
            </span>
          </div>
          <div className="tr-tablewrap">
            <div className="tr-scroll">
              <table className="tr-table ai-table ai-sessions" aria-label="AI sessions">
                <thead>
                  <tr>
                    <th scope="col">Session</th>
                    <th scope="col">Agent</th>
                    <th scope="col">User</th>
                    <th scope="col" className="tr-num">
                      Turns
                    </th>
                    <th scope="col" className="tr-num">
                      Model calls
                    </th>
                    <th scope="col" className="tr-num">
                      Failed
                    </th>
                    <th scope="col" className="tr-num">
                      Spend
                    </th>
                    <th scope="col" className="tr-num">
                      Last activity
                    </th>
                    <th scope="col">Tools</th>
                  </tr>
                </thead>
                <tbody>
                  {list.sessions.map((s) => (
                    <tr key={s.key} className="tr-row">
                      <td>
                        <Link className="tr-ep__link" href={sessionsHref(project, q, { session: s.key })} scroll={false} prefetch={false}>
                          <span className={`ai-kind ai-kind--${s.kind}`}>{s.kind === "conversation" ? "Chat" : "Run"}</span> <code>{sessionTitle(s)}</code>
                        </Link>
                      </td>
                      <td className={s.agent ? undefined : "tr-muted"}>{s.agent || "–"}</td>
                      <td className={s.consumer_id ? undefined : "tr-muted"}>{s.consumer_id ? consumerLabel(s) : "–"}</td>
                      <td className="tr-num">{formatCount(s.turns)}</td>
                      <td className="tr-num">{formatCount(s.calls)}</td>
                      <td className={`tr-num${s.errors ? " tr-5xx" : " tr-muted"}`}>{formatCount(s.errors)}</td>
                      <td className="tr-num">{spendCell(s, undefined).text}</td>
                      <td className="tr-num">
                        <CallTime at={s.last} />
                      </td>
                      <td className="tr-muted ai-sessions__tools" title={s.tools.join(", ")}>
                        {s.tools.slice(0, 2).join(", ") || "–"}
                        {s.tools.length > 2 ? ` +${s.tools.length - 2}` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <Pagination pathname={projectHref(project, "ai")} params={params} total={Math.min(list.total, 10_000 + parsePage(params).per)} label="Sessions pages" always className="tr-pg" />
        </section>
      )}
    </>
  );
}

/** One session as a thread: its turns down the page, and what it used beside them. */
export function AiSessionView({ project, query: q, session, drawer }: { project: string; query: AiQuery; session: AiSession | 404 | null; drawer: CallDrawer | null }) {
  const back = (
    <Link className="ai-back" href={sessionsHref(project, q, { session: "" })} scroll={false} prefetch={false}>
      ← Sessions
    </Link>
  );
  if (session === null || session === 404) {
    return (
      <>
        {back}
        {session === 404 ? <p className="tr-empty">This session is no longer kept.</p> : <ErrorState text="The session couldn’t be loaded just now." href={aiHref(project, q)} />}
      </>
    );
  }
  const s = session.session;
  const first = session.turns[0];
  const title = sessionTitle(s, first ? madeBy(first.steps[0]?.call ?? { method: first.method, path: first.path, job_name: first.job_name, attribution: "request" }) : undefined);
  const loops = session.turns.filter((t) => t.loop).length;
  return (
    <>
      {back}
      <header className="ai-session__head">
        <h2>
          <span className={`ai-kind ai-kind--${s.kind}`}>{s.kind === "conversation" ? "Chat" : "Run"}</span> <code>{title}</code>
        </h2>
        <p className="tr-sec__meta">
          {s.agent ? `${s.agent} · ` : ""}
          {s.consumer_id ? (
            <>
              <Link href={consumersHref(project, { range: q.range, env: q.env, consumer: s.consumer_id })} prefetch={false}>
                {consumerLabel(s)}
              </Link>
              {" · "}
            </>
          ) : null}
          <CallTime at={s.first} /> to <CallTime at={s.last} />
        </p>
      </header>
      {session.truncated ? <p className="tr-fnote">This session has more than 2,000 model calls; the newest 2,000 are shown.</p> : null}
      {session.spans_cut ? <p className="tr-fnote">Some turns have more than 2,000 spans; their tool work counts the earliest 2,000.</p> : null}
      <div className="ai-session">
        <ol className="ai-thread" aria-label="Turns">
          {session.turns.map((t, i) => (
            <Turn key={t.trace_id || t.steps[0]?.call.id || i} project={project} q={q} turn={t} index={i + 1} />
          ))}
        </ol>
        <aside className="ai-session__side" aria-label="Session summary">
          <dl className="ai-made">
            <div>
              <dt>Spend</dt>
              <dd>{spendCell(s, undefined).text}</dd>
            </div>
            <div>
              <dt>Turns</dt>
              <dd>{formatCount(s.turns)}</dd>
            </div>
            <div>
              <dt>Model calls</dt>
              <dd>
                {formatCount(s.calls)}
                {s.errors ? <span className="tr-5xx"> ({formatCount(s.errors)} failed)</span> : null}
              </dd>
            </div>
            <div>
              <dt>Tokens</dt>
              <dd>
                {formatTokens(s.input_tokens)} in, {formatTokens(s.output_tokens)} out
              </dd>
            </div>
            {loops ? (
              <div>
                <dt>Possible loops</dt>
                <dd className="ai-loop-text">
                  {loops} {loops === 1 ? "turn" : "turns"}
                </dd>
              </div>
            ) : null}
          </dl>
          <h3 className="cs-drawer__h">Tools asked for</h3>
          {session.tool_use.length ? (
            <ul className="ai-tools">
              {session.tool_use.map((t) => (
                <li key={t.name}>
                  <Link href={sessionsHref(project, q, { session: "", tool: t.name })} scroll={false} prefetch={false} title={`Sessions that asked for ${t.name}`}>
                    <code>{t.name}</code>
                  </Link>
                  <span className="tr-muted">×{formatCount(t.calls)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="tr-fnote">No tools: the models answered directly.</p>
          )}
        </aside>
      </div>
      {drawer ? <CallDrawerView project={project} q={q} drawer={drawer} /> : null}
    </>
  );
}

/** One turn: what ran it, its timing bar, then its steps in order. */
function Turn({ project, q, turn: t, index }: { project: string; q: AiQuery; turn: AiSessionTurn; index: number }) {
  const start = Date.parse(t.start);
  // The bar spans the turn up to the end of its last stretch, model call or tool work.
  const span = Math.max(1, ...t.steps.map((st) => Date.parse(st.call.timestamp) - start + st.call.duration_ms + st.work.duration_ms), t.duration_ms);
  const times = turnTimes(t);
  const reason = loopReason(t);
  const request = t.request_id
    ? `${exploreHrefFor(project, { range: q.range, env: q.env, method: t.method, path: t.path, from: q.from, to: q.to })}&request=${encodeURIComponent(t.request_id)}`
    : "";
  return (
    <li className={`ai-turn${t.loop ? " is-loop" : ""}`}>
      <div className="ai-turn__head">
        <span className="ai-turn__n">Turn {index}</span>
        <span>{t.path ? `${t.method.toUpperCase()} ${t.path}` : t.job_name ? `job ${t.job_name}` : "outside a request"}</span>
        <span className="tr-muted">
          <CallTime at={t.start} /> · {formatLatency(t.duration_ms)} · {spendCell(t, undefined).text}
        </span>
        {t.loop ? <span className="ai-loop">Possible loop: {reason}</span> : null}
        {request || isTraceId(t.trace_id) ? (
          <span className="ai-turn__req">
            {request ? <a href={request}>Open request</a> : null}
            {isTraceId(t.trace_id) ? (
              <Link href={traceHref(project, t.trace_id)} prefetch={false}>
                Open trace
              </Link>
            ) : null}
          </span>
        ) : null}
      </div>
      <div className="ai-bar" aria-hidden="true">
        {t.steps.map((st) => {
          const at = Date.parse(st.call.timestamp);
          const model = barSpan(start, span, at, st.call.duration_ms);
          const work = barSpan(start, span, at + st.call.duration_ms, st.work.duration_ms);
          return (
            <span key={st.call.id}>
              <i className={`ai-bar__model${st.call.status === "error" ? " is-error" : ""}`} style={{ left: `${model.left}%`, width: `${Math.max(model.width, 0.6)}%` }} />
              {st.work.spans ? <i className="ai-bar__tool" style={{ left: `${work.left}%`, width: `${Math.max(work.width, 0.4)}%` }} /> : null}
            </span>
          );
        })}
      </div>
      <p className="ai-bar__legend tr-muted">
        <i className="ai-bar__model" /> model {formatLatency(times.model)} <i className="ai-bar__tool" /> tools {formatLatency(times.tools)}
        {times.other >= 1 ? <> · other {formatLatency(times.other)}</> : null}
      </p>
      <ol className="ai-steps">
        {t.steps.map((st, i) => (
          <Step key={st.call.id} project={project} q={q} step={st} index={i + 1} last={i === t.steps.length - 1} retry={retryOf(t.steps, i)} />
        ))}
      </ol>
    </li>
  );
}

/** One model step: the model and what it cost, the tools it asked for, then the work they did. */
function Step({ project, q, step: st, index, last, retry }: { project: string; q: AiQuery; step: AiSessionStep; index: number; last: boolean; retry: number }) {
  const c = st.call;
  const failed = c.status === "error";
  const outcome = failed ? `failed: ${c.error_type || "error"}` : st.tools.length ? "asked for tools" : last ? "answered" : c.finish_reason || "done";
  return (
    <li className={`ai-step${failed ? " is-error" : ""}`}>
      <div className="ai-step__line">
        <span className="ai-step__n" aria-hidden="true">
          {index}
        </span>
        <Link href={aiHref(project, { ...q, call: c.id })} scroll={false} prefetch={false}>
          <code>{callModel(c)}</code>
        </Link>
        {retry ? <span className="ai-retry">retry of step {retry}</span> : null}
        <span className="tr-muted">
          {c.usage_estimated ? "~" : ""}
          {formatTokens(inputTokens(c.usage))} in → {formatTokens(outputTokens(c.usage))} out · {formatLatency(c.duration_ms)} ·{" "}
          {c.cost_nusd === null ? "unpriced" : spendCell({ calls: 1, cost_nusd: c.cost_nusd, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 }, undefined).text}
        </span>
        <span className={failed ? "tr-5xx" : "tr-muted"}>{outcome}</span>
      </div>
      {st.tools.length ? (
        <ul className="ai-step__tools" aria-label="Tools asked for">
          {st.tools.map((t) => (
            <li key={t.name}>
              <code>{toolLabel(t)}</code>
            </li>
          ))}
        </ul>
      ) : null}
      <StepContent project={project} q={q} step={st} />
      {st.work.spans ? (
        <details className="ai-step__work">
          <summary>
            {formatCount(st.work.spans)} {st.work.spans === 1 ? "span" : "spans"} · {formatLatency(st.work.duration_ms)}
            {st.work.errors ? <span className="tr-5xx"> · {st.work.errors} failed</span> : null}
            <span className="tr-muted"> · {st.work.names.slice(0, 2).join(", ")}</span>
          </summary>
          <ul>
            {st.work.names.map((n) => (
              <li key={n}>
                <code>{n}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

/** A step's prompt and reply, collapsed; nothing when none was captured (the drawer says so). */
function StepContent({ project, q, step: st }: { project: string; q: AiQuery; step: AiSessionStep }) {
  const c = st.content;
  if (!c || c.state === "none" || c.state === "off") return null;
  if (c.state === "hidden") return <HiddenContent />;
  if (c.state === "unavailable") return <p className="tr-fnote ai-step__msgs-more">Messages couldn’t be loaded just now.</p>;
  if (c.state === "omitted") {
    return (
      <p className="tr-fnote ai-step__msgs-more">
        <Link href={aiHref(project, { ...q, call: st.call.id })} scroll={false} prefetch={false}>
          Open the call
        </Link>{" "}
        to read its messages.
      </p>
    );
  }
  const n = messageCount(c);
  return (
    <details className="ai-step__msgs">
      <summary>
        {n} {n === 1 ? "message" : "messages"}
        {c.reply ? <span className="tr-muted"> · with the reply</span> : null}
      </summary>
      <Transcript content={c} />
    </details>
  );
}
