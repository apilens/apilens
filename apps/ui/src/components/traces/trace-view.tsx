"use client";

import Link from "next/link";
import { exploreUrl } from "@/lib/explore-query";
import { statusText } from "@/lib/http-status";
import type { TraceRead } from "@/lib/identity";
import { leadRequest, tracesHref } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { CallTime } from "../ai/when";
import { CopyValue } from "../copy-value";
import { Timeline } from "../explore/request-panel";
import { PageHeader } from "../page-header";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "./traces.css";

/**
 * One trace's page (ADR 0012): what made it (the request, its consumer; each request of the
 * trace opens in Explore), then the waterfall of its spans and logs, the request drawer's own,
 * read as an agent tree: agent and tool spans named, AI calls under the agent that made them.
 */
export function TraceView({ project, trace }: { project: string; trace: TraceRead }) {
  const requests = trace.requests ?? [];
  const lead = leadRequest(requests);
  const spans = trace.spans ?? [];
  const logs = trace.logs ?? [];
  const llmCalls = trace.llm_calls ?? [];
  const services = [...new Set(spans.map((s) => s.service_name).filter(Boolean))];
  return (
    <div className="page tr tc tc-trace">
      <Link className="tc-back" href={tracesHref(project, {})} prefetch={false}>
        ← Traces
      </Link>
      <PageHeader title="Trace" lead={lead ? `${lead.method} ${lead.path}` : "A trace no API request started"} />
      <dl className="tc-made">
        <div>
          <dt>Trace ID</dt>
          <dd>
            <CopyValue value={trace.trace_id} label="trace id" />
          </dd>
        </div>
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
        {services.length ? (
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
        pricingNote={trace.pricing_degraded ? "Some of this project’s AI prices couldn’t be read, so some costs here may be at list price." : ""}
        sampled={spans.length > 0 || llmCalls.length === 0}
        empty="This trace’s spans were not kept: the request was not sampled, did not fail and was not slow. Its request above still has the exact numbers."
      />
    </div>
  );
}
