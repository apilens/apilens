"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { windowAround } from "@/lib/explore-detail";
import { exploreUrl, makeCond } from "@/lib/explore-query";
import { formatAgo } from "@/lib/first-data";
import { statusText } from "@/lib/http-status";
import type { IssueSample, NamedApp, ServerStack } from "@/lib/identity";
import { releasedTraceLogsHref } from "@/lib/logs";
import { formatExact } from "@/lib/passkey-settings";
import { AppNamesProvider } from "../explore/app-names";
import { RequestDrawer, RequestPanel } from "../explore/request-panel";
import { Half, ServerStackView, Trace, TraceLogs, useLiveDetail } from "../incidents/failing-requests";
import "./issue-detail.css";

/**
 * The Issue's events one at a time, newest first: Latest and Oldest jump to the ends, the arrows
 * step through the rest. Each shows its exception with the stack, the request that raised it and,
 * while the request log still keeps that request, its payload, trace and the trace's logs.
 * "Open request" opens the full request drawer in place. `logs` says this install has released
 * Logs: until then no link leads there.
 */
export function IssueEvents({ project, samples, stack, apps, now, tz, logs }: { project: string; samples: IssueSample[]; stack?: ServerStack; apps: NamedApp[]; now: number; tz: string; logs: boolean }) {
  const router = useRouter();
  const [at, setAt] = useState(0);
  const [drawer, setDrawer] = useState<string | null>(null);
  const sample = samples[Math.min(at, samples.length - 1)] ?? null;
  const live = useLiveDetail(project, sample?.request_id || null);
  if (!sample)
    return (
      <>
        <p className="inc-note">No events in this range.</p>
        {stack ? (
          <div id="isd-latest-stack" className="inc-block">
            <h4>Latest stack</h4>
            <ServerStackView stack={stack} project={project} />
          </div>
        ) : null}
      </>
    );
  const detail = live.kind === "detail" ? live.data : null;
  const last = samples.length - 1;
  const around = windowAround(sample.timestamp, 5) ?? {};
  const envCond = sample.environment ? makeCond("env", "eq", sample.environment) : null;
  const toExplore = (conds: ReturnType<typeof makeCond>[], extra: { from?: string; to?: string } = around) =>
    exploreUrl(project, { range: "24h", ...extra, conds: [envCond, ...conds].filter((c): c is NonNullable<typeof c> => c !== null) });
  const traceCond = sample.trace_id ? makeCond("trace_id", "eq", sample.trace_id) : null;
  const r = sample.request;
  const failed = r.status_code >= 500 ? "5xx" : r.status_code >= 400 ? "4xx" : "ok";
  const logsHref = releasedTraceLogsHref(logs, project, sample.trace_id);

  return (
    <div className="isd-events">
      <div className="isd-nav" role="group" aria-label="Events">
        <span className="isd-nav__count">
          Event {at + 1} of {samples.length}
        </span>
        <span className="isd-nav__spacer" />
        <button type="button" className={`isd-nav__btn${at === 0 ? " is-active" : ""}`} onClick={() => setAt(0)} aria-pressed={at === 0}>
          Latest
        </button>
        <button type="button" className={`isd-nav__btn${at === last ? " is-active" : ""}`} onClick={() => setAt(last)} aria-pressed={at === last} disabled={last === 0}>
          Oldest
        </button>
        <button type="button" className="isd-nav__btn" onClick={() => setAt(Math.max(0, at - 1))} disabled={at === 0} aria-label="Newer event">
          ‹
        </button>
        <button type="button" className="isd-nav__btn" onClick={() => setAt(Math.min(last, at + 1))} disabled={at === last} aria-label="Older event">
          ›
        </button>
      </div>

      <section className="inc-sample isd-event" aria-label="Event">
        <div className="inc-sample__top">
          <p className="inc-sample__line">
            <span className={`inc-status inc-status--${failed}`} title={statusText(r.status_code)}>
              {r.status_code}
            </span>
            <span className="inc-sample__method">{r.method}</span>
            <span className="inc-sample__path" title={r.path}>
              {r.path}
            </span>
          </p>
          <div className="inc-sample__actions">
            {sample.request_id ? (
              <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => setDrawer(sample.request_id ?? null)}>
                Open request
              </button>
            ) : null}
            {traceCond ? (
              <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={toExplore([traceCond])}>
                Trace in Explore
              </Link>
            ) : null}
          </div>
        </div>
        <dl className="inc-facts">
          <div>
            <dt>When</dt>
            <dd title={formatExact(sample.timestamp, tz)}>{formatAgo(sample.timestamp, now)}</dd>
          </div>
          <div>
            <dt>Environment</dt>
            <dd>{sample.environment}</dd>
          </div>
          {sample.release ? (
            <div>
              <dt>Release</dt>
              <dd>{sample.release}</dd>
            </div>
          ) : null}
          <div>
            <dt>Consumer</dt>
            <dd>{r.consumer_id || "Anonymous"}</dd>
          </div>
          {sample.trace_id ? (
            <div>
              <dt>Trace</dt>
              <dd className="inc-mono" title={sample.trace_id}>
                {sample.trace_id.slice(0, 12)}…
                {logsHref ? (
                  <>
                    {" "}
                    <Link href={logsHref} prefetch={false}>
                      Open in Logs
                    </Link>
                  </>
                ) : null}
              </dd>
            </div>
          ) : null}
        </dl>

        <nav className="inc-jump" aria-label="Jump to">
          <span>Jump to</span>
          <a href="#isd-exception">Exception</a>
          {detail ? (
            <>
              <a href="#isd-payload">Payload</a>
              <a href="#isd-trace">Trace</a>
              <a href="#isd-logs">Logs</a>
            </>
          ) : null}
        </nav>

        <div id="isd-exception" className="inc-block">
          <h4>Exception</h4>
          {sample.stack ? <ServerStackView stack={sample.stack} project={project} /> : <pre className="inc-code inc-code--stack">{sample.stack_trace || sample.message}</pre>}
        </div>

        {live.kind === "loading" ? (
          <p className="inc-note">Reading the request…</p>
        ) : !detail ? (
          <p className="inc-note">The request that raised this event is no longer kept, so its payload and trace are not shown.</p>
        ) : (
          <>
            <div id="isd-payload" className="inc-halves">
              <Half title="Request" headers={detail.request.request_headers ?? ""} body={detail.request.request_body ?? ""} empty="No headers or body were captured for the request." />
              <Half title="Response" headers={detail.request.response_headers ?? ""} body={detail.request.response_body ?? ""} empty="No headers or body were captured for the response." />
            </div>
            <div id="isd-trace" className="inc-trace-wrap">
              <h4>
                Trace <span className="inc-actor">{(detail.spans ?? []).length === 1 ? "1 span" : `${(detail.spans ?? []).length} spans`}</span>
              </h4>
              <Trace key={sample.request_id} role="latest" spans={detail.spans ?? []} />
            </div>
            <div id="isd-logs" className="inc-block">
              <h4>
                Logs <span className="inc-actor">of this trace</span>
              </h4>
              <TraceLogs logs={detail.logs ?? []} tz={tz} />
            </div>
          </>
        )}
      </section>

      {drawer ? (
        <AppNamesProvider apps={apps}>
          <RequestDrawer label="Request details" onClose={() => setDrawer(null)}>
            <RequestPanel
              key={drawer}
              project={project}
              id={drawer}
              row={null}
              inList={false}
              link={exploreUrl(project, { range: "24h", ...around, conds: [], id: drawer })}
              api={{ conds: [], setConds: (conds) => router.push(toExplore(conds)), setWindow: (from, to) => router.push(toExplore([], { from, to })) }}
              onClose={() => setDrawer(null)}
              onMove={() => {}}
              canPrev={false}
              canNext={false}
              onShowInList={(t) => router.push(exploreUrl(project, { range: "24h", ...(windowAround(t, 5) ?? {}), conds: [], id: drawer }))}
              logs={logs}
            />
          </RequestDrawer>
        </AppNamesProvider>
      ) : null}
    </div>
  );
}
