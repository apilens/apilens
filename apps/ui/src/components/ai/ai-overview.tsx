import Link from "next/link";
import type { ReactNode } from "react";
import { type AiQuery, aiHref, callsHref, pendingNote, unpricedNote } from "@/lib/ai-view";
import { consumerLabel, consumersHref, formatCount } from "@/lib/consumers";
import { formatPercent, ratio } from "@/lib/format";
import type { AiOverview, AiSpend } from "@/lib/identity";
import { formatTokens, spendCell } from "@/lib/llm-calls";
import { endpointHref, formatLatency, scopeText } from "@/lib/traffic";
import { ErrorState } from "../states";
import { LiveNumber } from "../traffic/live";
import { SetPriceLink, SetPriceList } from "./set-price";

/**
 * The AI view's overview (ADR 0011, P5): what the range's LLM calls cost, their tokens, errors
 * and latency, then the models, endpoints and users that spent the most. An endpoint opens its
 * requests in Explore and a user opens their drawer on Consumers, so spend leads back to the API.
 */
export function AiOverviewView({ project, query: q, overview }: { project: string; query: AiQuery; overview: AiOverview | null }) {
  const scope = scopeText(q);
  if (overview === null) return <ErrorState text="AI spend couldn’t be loaded just now." href={aiHref(project, q)} />;
  const t = overview.totals;
  const pending = pendingNote(overview.pending);
  if (t.calls === 0) {
    return (
      <p className="tr-empty" role="status">
        No AI calls in {scope}.{pending ? ` ${pending}` : ""}
      </p>
    );
  }
  const note = unpricedNote(overview.unpriced, t.unpriced_calls);
  const total = spendCell(t, t);
  return (
    <>
      <section className="tr-sec" aria-label="AI spend">
        <dl className="tr-strip">
          <Stat label="Spend" value={total.text} aside={total.unpriced || "priced calls"} />
          <Stat label="Calls" value={formatCount(t.calls)} aside={overview.errors ? `${formatCount(overview.errors)} failed (${formatPercent(ratio(overview.errors, t.calls))})` : "none failed"} />
          <Stat label="Tokens" value={formatTokens(t.input_tokens + t.output_tokens)} aside={`${formatTokens(t.input_tokens)} in, ${formatTokens(t.output_tokens)} out`} />
          <Stat label="Latency p95" value={latency(overview.duration_p95_ms)} aside={`p50 ${latency(overview.duration_p50_ms)}`} />
          <Stat label="First token p95" value={latency(overview.ttft_p95_ms)} aside={overview.ttft_p95_ms === null ? "no streamed calls" : "streamed calls"} />
        </dl>
        {note ? <p className="ai-note">{note}</p> : null}
        {note ? <SetPriceList project={project} models={overview.unpriced} /> : null}
        {pending ? <p className="ai-note">{pending}</p> : null}
      </section>

      <Table title="Models" meta={`by cost in ${scope}`} head={["Model", "Calls", "Tokens in", "Tokens out", "Failed", "Spend"]}>
        {overview.models.map((m) => (
          <tr key={`${m.provider}/${m.model}`}>
            <td>
              <Link href={callsHref(project, q, { model: m.model, provider: m.provider })} scroll={false} prefetch={false} aria-label={`${m.model}: its calls`}>
                <code>{m.model}</code>
              </Link>{" "}
              <span className="tr-muted">{m.provider}</span>
            </td>
            <td className="tr-num">{formatCount(m.calls)}</td>
            <td className="tr-num">{formatTokens(m.input_tokens)}</td>
            <td className="tr-num">{formatTokens(m.output_tokens)}</td>
            <td className={`tr-num${m.errors ? " tr-5xx" : " tr-muted"}`}>{formatCount(m.errors)}</td>
            <Spend spend={m} total={t} setPrice={m.unpriced_calls > 0 ? <SetPriceLink project={project} provider={m.provider} model={m.model} /> : null} />
          </tr>
        ))}
      </Table>

      <Table title="Endpoints" meta="calls made while serving a request" head={["Endpoint", "Calls", "Spend"]}>
        {overview.endpoints.map((e) => (
          <tr key={`${e.method} ${e.path}`}>
            <td>
              <a href={endpointHref(project, e, { range: q.range, env: q.env, app: q.app, from: q.from, to: q.to })} title="Open its requests in Explore">
                <span className="tr-muted">{e.method.toUpperCase()}</span> <code>{e.path}</code>
              </a>
            </td>
            <td className="tr-num">
              <Link href={callsHref(project, q, { method: e.method, path: e.path })} scroll={false} prefetch={false} aria-label={`${formatCount(e.calls)} calls from ${e.method.toUpperCase()} ${e.path}`}>
                {formatCount(e.calls)}
              </Link>
            </td>
            <Spend spend={e} total={t} />
          </tr>
        ))}
        {overview.unlinked.calls > 0 ? (
          <tr>
            <td className="tr-muted">
              Outside a request <span className="ai-aside">background jobs, and work handed off without its route</span>
            </td>
            <td className="tr-num">{formatCount(overview.unlinked.calls)}</td>
            <Spend spend={overview.unlinked} total={t} />
          </tr>
        ) : null}
      </Table>

      <Table title="Users" meta="the users the SDK identified" head={["User", "Calls", "Spend"]} empty={`No identified user made AI calls in ${scope}.`}>
        {overview.consumers.map((c) => (
          <tr key={c.consumer_id}>
            <td>
              <Link href={consumersHref(project, { range: q.range, env: q.env, app: q.app, from: q.from, to: q.to, consumer: c.consumer_id })} prefetch={false}>
                <code>{consumerLabel(c)}</code>
              </Link>
            </td>
            <td className="tr-num">
              <Link href={callsHref(project, q, { consumer: c.consumer_id })} scroll={false} prefetch={false} aria-label={`${formatCount(c.calls)} calls for ${consumerLabel(c)}`}>
                {formatCount(c.calls)}
              </Link>
            </td>
            <Spend spend={c} total={t} />
          </tr>
        ))}
      </Table>
    </>
  );
}

/** A latency as Traffic writes it, `–` when there is none. */
const latency = (ms: number | null) => (ms === null ? "–" : formatLatency(ms));

function Stat({ label, value, aside }: { label: string; value: string; aside: string }) {
  return (
    <div className="tr-strip__item">
      <dt>{label}</dt>
      <dd>
        <LiveNumber text={value} />
        <span className="tr-strip__aside">{aside}</span>
      </dd>
    </div>
  );
}

/** One of the overview's tables: a section header, then the rows (or `empty` when there are none). */
function Table({ title, meta, head, empty, children }: { title: string; meta: string; head: string[]; empty?: string; children: ReactNode[] | ReactNode }) {
  const rows = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
  return (
    <section className="tr-sec tr-sec--table" aria-label={title}>
      <div className="tr-sec__head">
        <h2>{title}</h2>
        <span className="tr-sec__meta">{meta}</span>
      </div>
      {rows.length === 0 && empty ? (
        <p className="tr-empty">{empty}</p>
      ) : (
        <div className="tr-tablewrap">
          <div className="tr-scroll">
            <table className="tr-table ai-table" aria-label={title}>
              <thead>
                <tr>
                  {head.map((h, i) => (
                    <th key={h} scope="col" className={i === 0 ? undefined : "tr-num"}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>{rows}</tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

/** A row's spend: the cost, its share of the range's, and calls with no known price beside it (with "Set price" on a model's row). */
function Spend({ spend, total, setPrice }: { spend: AiSpend; total: AiSpend; setPrice?: ReactNode }) {
  const cell = spendCell(spend, total);
  return (
    <td className="tr-num" title={cell.title}>
      {cell.text}
      {cell.share ? <span className="ai-share"> ({cell.share})</span> : null}
      {cell.unpriced ? <span className="ai-unpriced">{cell.unpriced}</span> : null}
      {setPrice}
    </td>
  );
}
