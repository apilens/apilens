"use client";

import Link from "next/link";
import { useState } from "react";
import { exploreUrl } from "@/lib/explore-query";
import { statusText } from "@/lib/http-status";
import type { TraceRead } from "@/lib/identity";
import { callsText, detectorLabel, findingsBySpan, issueHref } from "@/lib/issues";
import { attributionText, leadRequest, serviceSummary, shareText, tracesHref } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { durationText, traceStats } from "@/lib/waterfall";
import { CopyValue } from "../copy-value";
import { CallTime } from "../when";
import { LogDetail, type SpanFinding } from "../explore/request-panel";
import { DepsSummary } from "./deps-summary";
import { Waterfall } from "./waterfall";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "./traces.css";
import "./trace-page.css";

type Tab = "waterfall" | "logs" | "dependencies" | "services" | "issues";

const levelTone = (level: string) => (/^(error|critical|fatal)$/i.test(level) ? "error" : /^warn/i.test(level) ? "warn" : "plain");

/**
 * One trace's page (ADR 0012): breadcrumbs ending in the trace id, a header with the trace's numbers and where it came from,
 * tabs, then the waterfall with the selected span's drawer docked right.
 * `logsHref` lists the trace's logs on the Logs page; null until this install releases Logs.
 */
export function TraceView({ project, trace, focusSpanId = "", logsHref }: { project: string; trace: TraceRead; focusSpanId?: string; logsHref: string | null }) {
  const requests = trace.requests ?? [];
  const lead = leadRequest(requests);
  const spans = trace.spans ?? [];
  const logs = trace.logs ?? [];
  const stats = traceStats(spans, logs);
  const what = attributionText(trace.attribution);
  const byService = serviceSummary(spans);
  const withDeps = requests.filter((r) => r.deps?.groups?.length);
  // Performance findings (ADR 0018), each on its offender span of the waterfall.
  const found = (trace.performance_issues ?? []).map((f) => ({
    ...f,
    label: detectorLabel(f.detector),
    text: `${f.calls > 1 ? `${callsText(f.calls)} of ` : ""}${f.subject} took ${formatLatency(f.total_ms)} in this trace.`,
    href: f.issue_id ? issueHref(project, f.issue_id, { range: "7d", env: "" }) : "",
  }));
  const findings: ReadonlyMap<string, SpanFinding[]> = findingsBySpan(found);
  const [tab, setTab] = useState<Tab>("waterfall");

  const starts = spans.map((s) => Date.parse(s.start)).filter(Number.isFinite);
  const root = starts.length ? Math.max(...spans.map((s) => Date.parse(s.start) + s.duration_ms).filter(Number.isFinite)) - Math.min(...starts) : (lead?.response_time_ms ?? 0);
  const tabs: { id: Tab; label: string; count?: number; show: boolean }[] = [
    { id: "waterfall", label: "Waterfall", show: true },
    { id: "logs", label: "Logs", count: logs.length, show: true },
    { id: "dependencies", label: "Dependencies", count: withDeps.reduce((n, r) => n + (r.deps?.groups?.length ?? 0), 0), show: withDeps.length > 0 },
    { id: "services", label: "Services", count: byService.length, show: byService.length > 1 },
    { id: "issues", label: "Performance issues", count: found.length, show: found.length > 0 },
  ];

  return (
    <div className="page tp">
      <nav className="tp-crumbs" aria-label="Breadcrumbs">
        <Link href={tracesHref(project, {})} prefetch={false}>
          Traces
        </Link>
        {lead ? (
          <>
            <span aria-hidden="true">/</span>
            <Link href={tracesHref(project, { method: lead.method, path: lead.path })} prefetch={false}>
              {lead.method} {lead.path}
            </Link>
          </>
        ) : null}
        <span aria-hidden="true">/</span>
        <span className="tp-crumbs__id" title={trace.trace_id}>
          {trace.trace_id.slice(0, 8)}…{trace.trace_id.slice(-8)}
        </span>
        <CopyValue value={trace.trace_id} label="trace id" className="tp-crumbs__copy" />
      </nav>

      <header className="tp-head">
        <h1 className="tp-title">
          {lead ? (
            <>
              <span className="tp-title__method">{lead.method}</span>
              <span>{lead.path}</span>
            </>
          ) : (
            <span>{what?.name || what?.label || "Trace"}</span>
          )}
          {lead && lead.status_code >= 400 ? <span className={`ah-badge ah-badge--mono ah-badge--${lead.status_code >= 500 ? "5xx" : "4xx"}`}>{lead.status_code}</span> : null}
          {what && trace.attribution?.kind !== "request" ? <span className="ah-badge ah-badge--mono">{what.label}</span> : null}
        </h1>
        <div className="tp-facts">
          <dl className="tp-stats">
            <div>
              <dt>Root duration</dt>
              <dd>{durationText(root)}</dd>
            </div>
            <div>
              <dt>Spans</dt>
              <dd>{stats.spans.toLocaleString("en-US")}</dd>
            </div>
            <div>
              <dt>Errors</dt>
              <dd className={stats.errors ? "is-error" : ""}>{stats.errors.toLocaleString("en-US")}</dd>
            </div>
            <div>
              <dt>Logs</dt>
              <dd>{logs.length.toLocaleString("en-US")}</dd>
            </div>
            <div>
              <dt>Services</dt>
              <dd>{stats.services.length}</dd>
            </div>
          </dl>
          <ul className="tp-meta">
            {lead ? (
              <li>
                <CallTime at={lead.timestamp} />
              </li>
            ) : null}
            {lead?.environment ? <li>{lead.environment}</li> : null}
            {lead ? <li>{statusText(lead.status_code)}</li> : null}
            {lead?.consumer_id ? <li>Consumer {lead.consumer_id}</li> : null}
            {stats.services.length === 1 ? <li>{stats.services[0]}</li> : null}
            {lead ? (
              <li>
                <Link href={exploreUrl(project, { id: lead.id })} prefetch={false}>
                  Open request
                </Link>
              </li>
            ) : null}
          </ul>
        </div>
        {what?.note ? <p className="tp-note">{what.note}</p> : null}
      </header>

      <div className="tp-tabs" role="tablist" aria-label="Trace">
        {tabs
          .filter((t) => t.show)
          .map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className="tp-tab" onClick={() => setTab(t.id)}>
              {t.label}
              {t.count ? <span className="tp-tab__count">{t.count.toLocaleString("en-US")}</span> : null}
            </button>
          ))}
      </div>

      {trace.truncated ? <p className="tp-note">This trace is larger than one page shows; its first 10,000 spans and 2,000 logs are here.</p> : null}

      {tab === "waterfall" ? (
        <Waterfall
          project={project}
          traceId={trace.trace_id}
          spans={spans}
          logs={logs}
          logsHref={logsHref}
          findings={findings}
          focusSpanId={focusSpanId}
          empty={
            requests.length
              ? "This trace’s spans were not kept: the request was not sampled, did not fail and was not slow. Its request still has the exact numbers."
              : "No spans are stored for this trace."
          }
        />
      ) : null}

      {tab === "logs" ? (
        <section className="tp-panel" aria-label="Logs">
          {logs.length ? (
            <ol className="sd-logs">
              {logs.map((l, i) => (
                <li key={`${l.timestamp}#${i}`} className={`sd-log sd-log--${levelTone(l.level)}`}>
                  <details>
                    <summary>
                      <span className="sd-log__at">
                        <CallTime at={l.timestamp} />
                      </span>
                      <span className="sd-log__lvl">{l.level.toLowerCase()}</span>
                      <span className="sd-log__msg">{l.message}</span>
                    </summary>
                    <LogDetail log={l} inlineException />
                  </details>
                </li>
              ))}
            </ol>
          ) : (
            <p className="wf-empty">No logs were written in this trace.</p>
          )}
          {logsHref ? (
            <p className="tp-note">
              <Link href={logsHref} prefetch={false}>
                Open these logs in Logs
              </Link>
            </p>
          ) : null}
        </section>
      ) : null}

      {tab === "dependencies" ? (
        <section className="tp-panel" aria-label="Dependencies">
          {withDeps.map((r) => (
            <DepsSummary key={r.id} deps={r.deps} title={requests.length > 1 ? `Dependencies of ${r.method} ${r.path}` : "Dependencies"} />
          ))}
        </section>
      ) : null}

      {tab === "services" ? (
        <section className="tp-panel" aria-label="Services">
          <div className="tr-tablewrap">
            <table className="tr-table">
              <thead>
                <tr>
                  <th scope="col">Service</th>
                  <th scope="col" className="tbl-num">
                    Spans
                  </th>
                  <th scope="col" className="tbl-num">
                    Failed
                  </th>
                  <th scope="col" className="tbl-num" title="Time in the service’s own spans, not in the spans under them.">
                    Own time
                  </th>
                  <th scope="col" className="tbl-num">
                    Share
                  </th>
                </tr>
              </thead>
              <tbody>
                {byService.map((s) => (
                  <tr key={s.service} className="tr-row">
                    <td>{s.service}</td>
                    <td className="tbl-num">{s.spans.toLocaleString("en-US")}</td>
                    <td className={`tbl-num${s.errors ? " tc-failed" : " tr-muted"}`}>{s.errors ? s.errors.toLocaleString("en-US") : "–"}</td>
                    <td className="tbl-num">{formatLatency(s.selfMs)}</td>
                    <td className="tbl-num">{shareText(s.share)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="tp-note">Own time is a span’s duration less the time its child spans cover.</p>
        </section>
      ) : null}

      {tab === "issues" ? (
        <section className="tp-panel" aria-label="Performance issues">
          <ul className="tp-issues">
            {found.map((f) => (
              <li key={`${f.detector}${f.span_id}`}>
                <strong>
                  {f.href ? (
                    <Link href={f.href} prefetch={false}>
                      {f.label}
                    </Link>
                  ) : (
                    f.label
                  )}
                </strong>
                <span>{f.text}</span>
              </li>
            ))}
          </ul>
          <p className="tp-note">Found in this trace’s stored spans. Each is marked on its span in the waterfall.</p>
        </section>
      ) : null}
    </div>
  );
}
