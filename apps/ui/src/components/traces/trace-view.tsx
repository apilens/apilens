"use client";

import Link from "next/link";
import { exploreUrl } from "@/lib/explore-query";
import { statusText } from "@/lib/http-status";
import type { TraceRead } from "@/lib/identity";
import { callsText, detectorLabel, findingsBySpan, issueHref } from "@/lib/issues";
import { traceLogsHref } from "@/lib/logs";
import { attributionText, leadRequest, serviceFills, serviceSummary, shareText, tracesHref } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { CallTime } from "../ai/when";
import { CopyValue } from "../copy-value";
import { type SpanFinding, Timeline } from "../explore/request-panel";
import { PageHeader } from "../page-header";
import { DepsSummary } from "./deps-summary";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "../ai/ai.css";
import "./traces.css";

/**
 * One trace's page (ADR 0012): what made it (the request, its consumer; each request of the
 * trace opens in Explore), then the waterfall of its spans and logs, the request drawer's own,
 * read as an agent tree: agent and tool spans named, AI calls under the agent that made them.
 */
export function TraceView({ project, trace, focusSpanId = "" }: { project: string; trace: TraceRead; focusSpanId?: string }) {
  const requests = trace.requests ?? [];
  const lead = leadRequest(requests);
  const spans = trace.spans ?? [];
  const logs = trace.logs ?? [];
  const llmCalls = trace.llm_calls ?? [];
  const services = [...new Set(spans.map((s) => s.service_name).filter(Boolean))];
  const what = attributionText(trace.attribution);
  // More than one service: each gets a colour, in the summary and on its rows of the waterfall.
  const byService = serviceSummary(spans);
  const fills = byService.length ? serviceFills(byService) : undefined;
  const withDeps = requests.filter((r) => r.deps?.groups?.length);
  // Performance findings (ADR 0018), each on its offender span of the waterfall.
  const found = (trace.performance_issues ?? []).map((f) => ({
    ...f,
    label: detectorLabel(f.detector),
    text: `${f.calls > 1 ? `${callsText(f.calls)} of ` : ""}${f.subject} took ${formatLatency(f.total_ms)} in this trace.`,
    href: f.issue_id ? issueHref(project, f.issue_id, { range: "7d", env: "" }) : "",
  }));
  const findings: ReadonlyMap<string, SpanFinding[]> = findingsBySpan(found);
  return (
    <div className="page tr tc tc-trace">
      <Link className="tc-back" href={tracesHref(project, {})} prefetch={false}>
        ← Traces
      </Link>
      <PageHeader title="Trace" lead={lead ? `${lead.method} ${lead.path}` : what ? what.name || what.label : "A trace no API request started"} />
      <dl className="tc-made">
        <div>
          <dt>Trace ID</dt>
          <dd>
            <CopyValue value={trace.trace_id} label="trace id" />
          </dd>
        </div>
        <div>
          <dt>Logs</dt>
          <dd>
            <Link href={traceLogsHref(project, trace.trace_id)} prefetch={false}>
              Open the trace’s logs
            </Link>
          </dd>
        </div>
        {what ? (
          <div>
            <dt>Kind</dt>
            <dd>
              <span className={`tc-kind tc-kind--${trace.attribution?.kind}`}>{what.label}</span>
              {trace.attribution?.kind === "job" && what.name ? (
                <>
                  {" "}
                  <code>{what.name}</code>
                </>
              ) : null}
              {what.note ? <p className="tc-kind__note">{what.note}</p> : null}
            </dd>
          </div>
        ) : null}
        {lead ? (
          <>
            <div>
              <dt>Made by</dt>
              <dd>
                <Link href={exploreUrl(project, { id: lead.id })} prefetch={false}>
                  <code>
                    {lead.method} {lead.path}
                  </code>
                </Link>{" "}
                · {statusText(lead.status_code)} · {formatLatency(lead.response_time_ms)}
              </dd>
            </div>
            <div>
              <dt>When</dt>
              <dd>
                <CallTime at={lead.timestamp} />
                {lead.environment ? ` · ${lead.environment}` : ""}
              </dd>
            </div>
            {lead.consumer_id ? (
              <div>
                <dt>Consumer</dt>
                <dd>{lead.consumer_id}</dd>
              </div>
            ) : null}
          </>
        ) : null}
        {services.length && !byService.length ? (
          <div>
            <dt>{services.length === 1 ? "Service" : "Services"}</dt>
            <dd>{services.join(", ")}</dd>
          </div>
        ) : null}
        {requests.length > 1 ? (
          <div>
            <dt>Requests</dt>
            <dd>
              <ul className="tc-requests">
                {requests.map((r) => (
                  <li key={r.id}>
                    <Link href={exploreUrl(project, { id: r.id })} prefetch={false}>
                      <code>
                        {r.method} {r.path}
                      </code>
                    </Link>{" "}
                    · {statusText(r.status_code)} · {formatLatency(r.response_time_ms)}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
      </dl>
      {byService.length ? (
        <section className="tc-deps" aria-label="Services">
          <h2 className="tc-deps__title">Services</h2>
          <div className="tr-tablewrap">
            <table className="tr-table">
              <thead>
                <tr>
                  <th scope="col">Service</th>
                  <th scope="col" className="tr-num">
                    Spans
                  </th>
                  <th scope="col" className="tr-num">
                    Failed
                  </th>
                  <th scope="col" className="tr-num" title="Time in the service’s own spans, not in the spans under them.">
                    Own time
                  </th>
                  <th scope="col" className="tr-num">
                    Share
                  </th>
                </tr>
              </thead>
              <tbody>
                {byService.map((s) => (
                  <tr key={s.service} className="tr-row">
                    <td>
                      <span className={`tr-swatch tc-svc__swatch ${fills?.get(s.service) ?? fills?.get("") ?? ""}`} aria-hidden="true" />
                      {s.service}
                    </td>
                    <td className="tr-num">{s.spans.toLocaleString("en-US")}</td>
                    <td className={`tr-num${s.errors ? " ai-failed" : " tr-muted"}`}>{s.errors ? s.errors.toLocaleString("en-US") : "–"}</td>
                    <td className="tr-num">{formatLatency(s.selfMs)}</td>
                    <td className="tr-num">{shareText(s.share)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="exd-tl__note">From this trace’s stored spans. Own time is a span’s duration less the time its child spans cover.</p>
        </section>
      ) : null}
      {withDeps.map((r) => (
        <DepsSummary key={r.id} deps={r.deps} title={requests.length > 1 ? `Dependencies of ${r.method} ${r.path}` : "Dependencies"} />
      ))}
      {found.length ? (
        <section className="tc-deps" aria-label="Performance issues">
          <h2 className="tc-deps__title">Performance issues</h2>
          <ul className="tc-requests">
            {found.map((f) => (
              <li key={`${f.detector}${f.span_id}`}>
                {f.href ? (
                  <Link href={f.href} prefetch={false}>
                    {f.label}
                  </Link>
                ) : (
                  f.label
                )}{" "}
                · {f.calls > 1 ? `${callsText(f.calls)} · ` : ""}
                {formatLatency(f.total_ms)} · <code>{f.subject}</code>
              </li>
            ))}
          </ul>
          <p className="exd-tl__note">Found in this trace’s stored spans. Each is marked on its span below.</p>
        </section>
      ) : null}
      {trace.llm_unavailable ? <p className="exd-tl__note">This trace’s AI calls couldn’t be loaded just now. Reload to try again.</p> : null}
      {trace.llm_truncated ? <p className="exd-tl__note">This trace has more than 600 AI calls; the first 600 show here.</p> : null}
      {trace.truncated ? <p className="exd-tl__note">This trace is larger than what one page shows; its first 10,000 spans and 2,000 logs are here.</p> : null}
      <Timeline
        spans={spans}
        logs={logs}
        at={lead?.timestamp ?? spans[0]?.start ?? ""}
        requestSpanId={lead?.span_id ?? ""}
        traced
        llmCalls={llmCalls}
        llmNote={null}
        inlineExceptions
        agentTree
        serviceFills={fills}
        findings={findings}
        focusSpanId={focusSpanId}
        pricingNote={trace.pricing_degraded ? "Some of this project’s AI prices couldn’t be read, so some costs here may be at list price." : ""}
        sampled={spans.length > 0 || llmCalls.length === 0}
        empty={
          requests.length
            ? "This trace’s spans were not kept: the request was not sampled, did not fail and was not slow. Its request above still has the exact numbers."
            : "No spans are stored for this trace."
        }
      />
    </div>
  );
}
