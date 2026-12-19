"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { exploreUrl, makeCond } from "@/lib/explore-query";
import { windowAround } from "@/lib/explore-detail";
import { statusText } from "@/lib/http-status";
import type { EvidenceRequest, EvidenceRole, EvidenceSample, EvidenceSpan, NamedApp, RequestDetailRead, ServerStack, TraceLog, TraceSpan } from "@/lib/identity";
import { BEFORE_LOGS_NOTE, evidenceTraceLog, SAMPLE_LABEL } from "@/lib/incidents";
import { traceLogsHref } from "@/lib/logs";
import { formatExact } from "@/lib/passkey-settings";
import { sourceHref } from "@/lib/repository";
import { detailRead, parseHeaders, requestDetailPath, spanFailed, waterfall } from "@/lib/request-detail";
import { EXCEPTION_LOGGER, type ExceptionBlock, exceptionLogs, frameLocation, parseException } from "@/lib/stack-trace";
import { formatLatency } from "@/lib/traffic";
import { AppNamesProvider } from "../explore/app-names";
import { RequestDrawer, RequestPanel, Timeline } from "../explore/request-panel";
import "../explore/explore.css";
import "./incidents.css";

/** The order of the sample tabs: the worst one explains the most, so it opens first. */
const ROLES: EvidenceRole[] = ["worst", "first", "latest"];
const TAB_LABEL: Record<EvidenceRole, string> = { worst: "Worst", first: "First", latest: "Latest" };

type Part = "exception" | "request" | "response" | "trace" | "logs";

const asSpan = (s: EvidenceSpan): TraceSpan => ({ ...s, events: s.events ?? [], links: [] });

/**
 * The id `GET /requests/{id}` reads, built the way the API builds it: base64url of
 * "<unix ms>:<trace id>:<span id>". Null when the request has no trace to find it by.
 */
export function evidenceRequestId(r: Pick<EvidenceRequest, "timestamp" | "trace_id" | "span_id">): string | null {
  const ms = Date.parse(r.timestamp);
  if (Number.isNaN(ms) || !r.trace_id) return null;
  const raw = `${ms}:${r.trace_id}:${r.span_id}`;
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A body as the viewer reads it: pretty JSON when it parses, else the text as stored. */
function prettyBody(text: string): string {
  const t = text.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return text;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return text;
  }
}

export function Headers({ text }: { text: string }) {
  const pairs = parseHeaders(text);
  if (!pairs) return <pre className="inc-code">{text}</pre>;
  return (
    <dl className="inc-kv">
      {pairs.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One side of the exchange: its headers and body, each folded away when empty. */
export function Half({ title, headers, body, empty }: { title: string; headers: string; body: string; empty: string }) {
  return (
    <section className="inc-half" aria-label={title}>
      {!headers && !body ? <p className="inc-note">{empty}</p> : null}
      {body ? (
        <details className="inc-sample__part" open>
          <summary>Body</summary>
          <pre className="inc-code">{prettyBody(body)}</pre>
        </details>
      ) : null}
      {headers ? (
        <details className="inc-sample__part">
          <summary>Headers</summary>
          <Headers text={headers} />
        </details>
      ) : null}
    </section>
  );
}

/** What one span says about itself: where it ran, how it ended, its attributes and its events (an exception's stack among them). */
export function SpanDetail({ span }: { span: TraceSpan }) {
  const attrs = Object.entries(span.attributes ?? {});
  const events = span.events ?? [];
  return (
    <div className="inc-span">
      <p className="inc-span__head">
        <strong>{span.name || span.span_id}</strong>
        <span className="inc-actor">
          {[span.service_name, span.kind, formatLatency(span.duration_ms)].filter(Boolean).join(" · ")}
        </span>
        {spanFailed(span) ? <span className="inc-sev inc-sev--critical">{span.status_message || "Error"}</span> : null}
      </p>
      {events.map((e, i) => {
        const a = e.attributes ?? {};
        const type = a["exception.type"];
        const message = a["exception.message"];
        const stack = a["exception.stacktrace"];
        return (
          <div key={`${e.name}-${i}`} className="inc-span__event">
            <p>
              <strong>{type || e.name}</strong>
              {message ? `: ${message}` : ""}
            </p>
            {stack ? <pre className="inc-code inc-code--stack">{stack}</pre> : null}
          </div>
        );
      })}
      {attrs.length > 0 ? (
        <details className="inc-sample__part">
          <summary>{attrs.length} attributes</summary>
          <dl className="inc-kv">
            {attrs.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </div>
  );
}

export type Live = { kind: "loading" } | { kind: "detail"; data: RequestDetailRead } | { kind: "gone" };

/**
 * The request as the request log still keeps it: its trace's spans and logs (exceptions with their
 * stacks among them). "gone" once the raw request has expired or could not be read; the page then
 * shows only what the Evidence froze.
 */
export function useLiveDetail(project: string, id: string | null): Live {
  const [live, setLive] = useState<Live>({ kind: "loading" });
  useEffect(() => {
    if (!id) return setLive({ kind: "gone" });
    const ctl = new AbortController();
    setLive({ kind: "loading" });
    (async () => {
      try {
        const res = await fetch(requestDetailPath(project, id), { signal: ctl.signal, cache: "no-store", headers: { accept: "application/json" } });
        const result = detailRead(res.status, await res.json().catch(() => null));
        setLive(result.kind === "detail" ? result : { kind: "gone" });
      } catch (err) {
        if ((err as Error).name !== "AbortError") setLive({ kind: "gone" });
      }
    })();
    return () => ctl.abort();
  }, [project, id]);
  return live;
}

/** Frames of a block shown before "Show all frames": the app's own frames, else the last few. */
const SHOWN_FRAMES = 6;

export function ExceptionBlockView({ block, outerFirst, setupHref }: { block: ExceptionBlock; outerFirst: boolean; setupHref?: string }) {
  const [all, setAll] = useState(false);
  const inApp = block.frames.filter((f) => f.inApp && !f.note);
  // Innermost frame first, the way the error reads from where it was raised; Python prints the outermost first.
  const picked = all || inApp.length === 0 ? block.frames : inApp;
  const frames = outerFirst ? [...picked].reverse() : picked;
  const shown = all ? frames : frames.slice(0, SHOWN_FRAMES);
  return (
    <div className="inc-exc">
      {block.label ? <p className="inc-exc__rel">{block.label}</p> : null}
      <p className="inc-exc__head">
        <strong>{block.type || "Exception"}</strong>
        {block.message ? <span>{block.message}</span> : null}
      </p>
      {shown.length > 0 ? (
        <ol className="inc-frames">
          {shown.map((f, i) => (
            <li key={`${frameLocation(f)}-${i}`} className={f.inApp ? "is-app" : undefined}>
              {f.note ? (
                <span className="inc-actor">{f.note}</span>
              ) : (
                <>
                  {f.href ? (
                    <a className="inc-frames__loc inc-link" href={f.href} target="_blank" rel="noreferrer noopener">
                      {frameLocation(f)}
                    </a>
                  ) : (
                    <span className="inc-frames__loc">{frameLocation(f)}</span>
                  )}
                  {f.inApp ? <span className="inc-frames__tag">In app</span> : null}
                  {f.code ? <code className="inc-frames__code">{f.code}</code> : null}
                  {f.sourceMapMissing ? (
                    <span className="inc-note">
                      Source map not uploaded
                      {setupHref ? (
                        <>
                          {" "}
                          <Link className="inc-link" href={setupHref}>
                            Set up source maps
                          </Link>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      {frames.length > shown.length || (!all && inApp.length > 0 && inApp.length < block.frames.length) ? (
        <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setAll(true)}>
          Show all {block.frames.length} frames
        </button>
      ) : null}
    </div>
  );
}

/** The exceptions the request's trace logged, each with its stack: the raised one first, then its causes. */
export function Exceptions({ logs }: { logs: TraceLog[] }) {
  const errors = exceptionLogs(logs);
  if (errors.length === 0) return <p className="inc-note">The trace logged no exception. The failure is in the response.</p>;
  return (
    <>
      {errors.map((l, i) => {
        if (l.stack?.exceptions.length) return <ServerStackView key={`${l.timestamp}-${i}`} stack={l.stack} />;
        const parsed = parseException(l.payload || l.message);
        return (
          <div key={`${l.timestamp}-${i}`} className="inc-exc-group">
            {parsed.blocks.length === 0 ? <pre className="inc-code inc-code--stack">{l.payload || l.message}</pre> : parsed.blocks.map((b, j) => <ExceptionBlockView key={j} block={b} outerFirst={parsed.format === "python"} />)}
          </div>
        );
      })}
    </>
  );
}

const RELATION_LABEL = { raised: "Raised", cause: "Caused by", context: "While handling", suppressed: "Suppressed" } as const;

/** The frames the server parsed at ingest (innermost first), one block per exception of the chain, the app's own frames highlighted. */
export function ServerStackView({ stack, project }: { stack: ServerStack; project?: string }) {
  return (
    <div className="inc-exc-group">
      {stack.exceptions.map((e, j) => (
        <ExceptionBlockView
          key={j}
          outerFirst={false}
          setupHref={project ? `/project/${project}/settings/sdk` : undefined}
          block={{
            relation: e.relation,
            label: RELATION_LABEL[e.relation],
            type: e.type,
            message: e.message ?? "",
            frames: e.frames.map((f) => ({
              fn: f.module ? `${f.module}.${f.function ?? ""}` : (f.function ?? ""),
              file: f.file ?? "",
              line: f.line ?? null,
              code: f.source ?? "",
              inApp: f.in_app,
              href: sourceHref(f.url) ?? undefined,
              sourceMapMissing: f.source_map_missing,
            })),
          }}
        />
      ))}
      {stack.truncated ? <p className="inc-note">{stack.truncated} characters of the stack were cut.</p> : null}
    </div>
  );
}

/** What the request's trace logged besides its exceptions, in order: the steps leading to the failure. */
export function TraceLogs({ logs, tz }: { logs: TraceLog[]; tz: string }) {
  const lines = logs.filter((l) => l.logger_name !== EXCEPTION_LOGGER).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  if (lines.length === 0) return <p className="inc-note">The trace logged nothing else.</p>;
  return (
    <ol className="inc-logs" aria-label="Logs of the trace">
      {lines.map((l, i) => (
        <li key={`${l.timestamp}-${i}`} className={`inc-logs__row inc-logs__row--${l.level.toLowerCase()}`}>
          <time className="inc-logs__time" dateTime={l.timestamp}>
            {formatExact(l.timestamp, tz)}
          </time>
          <span className="inc-logs__level">{l.level}</span>
          <span className="inc-logs__msg">{l.message}</span>
          {l.logger_name ? <span className="inc-logs__logger">{l.logger_name}</span> : null}
        </li>
      ))}
    </ol>
  );
}

/** The request's trace as a waterfall; a click on a span shows its detail under it. Failed spans open first. */
export function Trace({ role, spans }: { role: EvidenceRole; spans: TraceSpan[] }) {
  const { rows } = useMemo(() => waterfall(spans), [spans]);
  const firstFailed = rows.find((r) => spanFailed(r.span))?.span.span_id ?? rows[0]?.span.span_id ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const open = picked ?? firstFailed;
  if (rows.length === 0) return <p className="inc-note">This request has no trace.</p>;
  const span = rows.find((r) => r.span.span_id === open)?.span ?? null;
  return (
    <>
      <ol className="inc-trace" aria-label={`Trace of the ${role} failing request`}>
        {rows.map((r) => (
          <li key={r.span.span_id} className={`inc-trace__row${spanFailed(r.span) ? " is-failed" : ""}${r.span.span_id === open ? " is-open" : ""}`}>
            <button type="button" className="inc-trace__btn" onClick={() => setPicked(r.span.span_id)} aria-pressed={r.span.span_id === open}>
              <span className="inc-trace__name" style={{ paddingLeft: `${r.depth * 14}px` }} title={r.span.name}>
                {r.span.name || r.span.span_id}
              </span>
              <span className="inc-trace__svc">{r.span.service_name}</span>
              <span className="inc-trace__track" aria-hidden="true">
                <span className="inc-trace__bar" style={{ left: `${r.offset}%`, width: `max(2px, ${r.width}%)` }} />
              </span>
              <span className="inc-trace__dur">{formatLatency(r.span.duration_ms)}</span>
            </button>
          </li>
        ))}
      </ol>
      {span ? <SpanDetail span={span} /> : null}
    </>
  );
}

/**
 * The failing requests the Evidence kept (worst, first, latest) as tabs, one at a time, the way an
 * issue page walks its events: what was sent and answered (headers and bodies, as redacted), and
 * the trace it ran. "Open request" opens the full request drawer of Explore on this page, with
 * logs and services, while the raw request is still kept; Evidence stays after it expires.
 */
export function FailingRequests({ project, samples, apps, environment, tz, logsKept = true }: { project: string; samples: EvidenceSample[]; apps: NamedApp[]; environment: string; tz: string; logsKept?: boolean }) {
  const router = useRouter();
  const list = ROLES.map((r) => samples.find((s) => s.role === r)).filter((s): s is EvidenceSample => Boolean(s));
  const [role, setRole] = useState<EvidenceRole>(list[0]?.role ?? "worst");
  const [part, setPart] = useState<Part | null>(null);
  const [drawer, setDrawer] = useState<string | null>(null);
  const picked = list.find((s) => s.role === role) ?? list[0];
  const live = useLiveDetail(project, picked ? evidenceRequestId(picked.request) : null);
  if (!picked) return <p className="inc-note">No failing requests were captured.</p>;
  const sample = picked;
  const r = sample.request;
  const id = evidenceRequestId(r);
  const detail = live.kind === "detail" ? live.data : null;
  const frozen = (sample.trace ?? []).map(asSpan);
  // The live trace when the request log still has it (it may hold more spans than the frozen copy).
  const spans = detail && (detail.spans ?? []).length >= frozen.length ? (detail.spans ?? []) : frozen;
  const logs = detail?.logs ?? [];
  // The timeline shows the logs the Evidence froze; the live request only supplies the link to Logs.
  const timelineLogs = (sample.logs ?? []).map(evidenceTraceLog);
  const around = windowAround(r.timestamp, 5) ?? {};
  const traceCond = r.trace_id ? makeCond("trace_id", "eq", r.trace_id) : null;
  // Explore opened from here keeps the incident's environment; the trace or field picked is added to it.
  const envCond = environment ? makeCond("env", "eq", environment) : null;
  const toExplore = (conds: ReturnType<typeof makeCond>[], extra: { from?: string; to?: string } = around) =>
    exploreUrl(project, { range: "24h", ...extra, conds: [envCond, ...conds].filter((c): c is NonNullable<typeof c> => c !== null) });
  const failed = r.status_code >= 500 ? "5xx" : r.status_code >= 400 ? "4xx" : "ok";
  const errors = detail ? exceptionLogs(logs) : [];
  const fallback: Part = live.kind === "gone" || (detail && errors.length === 0) ? "response" : "exception";
  const shown = part ?? fallback;
  const parts: { key: Part; text: string; count?: number }[] = [
    { key: "exception", text: "Exception", count: detail ? errors.length : undefined },
    { key: "request", text: "Request" },
    { key: "response", text: "Response" },
    { key: "trace", text: "Trace", count: spans.length + timelineLogs.length },
    ...(detail ? [{ key: "logs" as Part, text: "Logs", count: logs.filter((l) => l.logger_name !== EXCEPTION_LOGGER).length }] : []),
  ];
  const facts = [formatExact(r.timestamp, tz), formatLatency(r.response_time_ms), r.consumer_id || "Anonymous", r.release ? `release ${r.release}` : ""].filter(Boolean);

  return (
    <div className="inc-fr">
      <section className="inc-sample" aria-label={SAMPLE_LABEL[sample.role]}>
        <h3 className="inc-sr">{SAMPLE_LABEL[sample.role]}</h3>
        <div className="inc-sample__top">
          <p className="inc-sample__line">
            <span className={`inc-status inc-status--${failed}`} title={statusText(r.status_code)}>
              {r.status_code}
            </span>
            <span className="inc-sample__method">{r.method}</span>
            <span className="inc-sample__path" title={r.raw_path || r.path}>
              {r.raw_path || r.path}
            </span>
          </p>
          {list.length > 1 ? (
            <div className="inc-pick" role="group" aria-label="Which failing request">
              {list.map((s) => (
                <button key={s.role} type="button" aria-pressed={s.role === sample.role} onClick={() => setRole(s.role)} title={`${s.request.status_code} · ${formatLatency(s.request.response_time_ms)}`}>
                  {TAB_LABEL[s.role]}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <p className="inc-sample__facts">
          {facts.join(" · ")}
          {id ? (
            <>
              {" · "}
              <button type="button" className="inc-linkbtn" onClick={() => setDrawer(id)}>
                Full request
              </button>
            </>
          ) : null}
          {traceCond ? (
            <>
              {" · "}
              <Link className="inc-link" href={toExplore([traceCond])}>
                Trace in Explore
              </Link>
            </>
          ) : null}
        </p>

        <div className="inc-parts" role="tablist" aria-label="Request parts">
          {parts.map((p) => (
            <button key={p.key} type="button" role="tab" aria-selected={p.key === shown} className={p.key === shown ? "is-active" : undefined} onClick={() => setPart(p.key)}>
              {p.text}
              {p.count ? <span className="inc-parts__n">{p.count}</span> : null}
            </button>
          ))}
        </div>

        <div className="inc-part" role="tabpanel" aria-label={parts.find((p) => p.key === shown)?.text}>
          {shown === "exception" ? (
            live.kind === "loading" ? <p className="inc-note">Reading the trace…</p> : live.kind === "gone" ? <p className="inc-note">The raw request has expired, so its exception is no longer kept. Its payloads and trace were kept with the incident.</p> : <Exceptions logs={logs} />
          ) : shown === "request" ? (
            <Half title="Request" headers={r.request_headers} body={r.request_payload} empty="No headers or body were captured for the request." />
          ) : shown === "response" ? (
            <Half title="Response" headers={r.response_headers} body={r.response_payload} empty="No headers or body were captured for the response." />
          ) : shown === "trace" ? (
            <>
              {logsKept ? null : <p className="inc-note">{BEFORE_LOGS_NOTE}</p>}
              {logsKept && sample.logs_cut ? <p className="inc-note">This trace wrote more logs than were kept: WARNING and above first, then the lines nearest the request.</p> : null}
              {detail && r.trace_id ? (
                <p className="inc-note">
                  <Link className="inc-link" href={traceLogsHref(project, r.trace_id)}>
                    Open in Logs
                  </Link>
                </p>
              ) : null}
              <Timeline key={sample.role} spans={spans} logs={timelineLogs} at={r.timestamp} requestSpanId={r.span_id} traced={Boolean(r.trace_id)} />
            </>
          ) : (
            <TraceLogs logs={logs} tz={tz} />
          )}
        </div>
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
              onShowInList={(at) => router.push(exploreUrl(project, { range: "24h", ...(windowAround(at, 5) ?? {}), conds: [], id: drawer }))}
            />
          </RequestDrawer>
        </AppNamesProvider>
      ) : null}
    </div>
  );
}
