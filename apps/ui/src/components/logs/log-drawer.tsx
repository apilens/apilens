"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useId, useState } from "react";
import { windowAround } from "@/lib/explore-detail";
import { exploreUrl } from "@/lib/explore-query";
import type { LogDetail, LogRequest, LogRow, NamedApp } from "@/lib/identity";
import { type AttrNode, LEVEL_LABEL, type LogsQuery, MAX_LOG_COLUMNS, attrTree, levelKey, logDetailPath, logEndpoint, logsHref, rangeReaching, timeContextHref, togglePin, traceContextHref, withFilter } from "@/lib/logs";
import { canDropLikeThis, dropLikeThisHref } from "@/lib/log-policy";
import { useCan } from "@/lib/permissions";
import { projectHref } from "@/lib/routes";
import { AppNamesProvider } from "../explore/app-names";
import { CopyAction } from "../explore/copy-action";
import type { FilterApi } from "../explore/field-actions";
import { RequestPanel } from "../explore/request-panel";
import { ServerStackView } from "../incidents/failing-requests";
import { LogTime } from "./log-time";
import "../explore/explore.css";
import "../incidents/incidents.css";

type Load = { kind: "loading" } | { kind: "detail"; data: LogDetail } | { kind: "not_found" } | { kind: "error" };
type Tab = "log" | "request" | "trace";
const TAB_LABEL: Record<Tab, string> = { log: "Log", request: "Request", trace: "Trace" };

/**
 * The Logs drawer (ADR 0025): one log read from `GET /logs/{id}`, in the sheet the request drawer
 * uses. The header names the level and time, with Copy link, Copy as JSON and Close (Esc). The
 * Log tab holds the full message, the template it was written from, where it came from, and its
 * attributes as a tree; each value can become a filter, an exclusion or a column of the list. The
 * Request tab is the request the log was written in, as the request drawer shows it: its headers,
 * bodies, timeline and raw record, under the request's own capture policy and retention.
 */
export function LogDrawer({ project, query: q, apps }: { project: string; query: LogsQuery; apps: readonly NamedApp[] }) {
  const router = useRouter();
  const id = q.log;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState<Tab>("log");
  const titleId = useId();
  const tabsId = useId();
  const closeHref = logsHref(project, q, { log: "" });

  useEffect(() => {
    const ctl = new AbortController();
    setLoad({ kind: "loading" });
    (async () => {
      try {
        const res = await fetch(logDetailPath(project, id), { signal: ctl.signal, cache: "no-store", headers: { accept: "application/json" } });
        if (res.status === 401) return window.location.reload();
        const body = (await res.json().catch(() => null)) as { ok?: boolean; detail?: LogDetail; code?: string } | null;
        if (body?.ok && body.detail) setLoad({ kind: "detail", data: body.detail });
        else setLoad(res.status === 404 || body?.code === "not_found" ? { kind: "not_found" } : { kind: "error" });
      } catch (err) {
        if ((err as Error).name !== "AbortError") setLoad({ kind: "error" });
      }
    })();
    return () => ctl.abort();
  }, [project, id, attempt]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The request panel closes back to the Log tab; Esc there is its own.
      if (e.key === "Escape" && !e.defaultPrevented && tab === "log") router.push(closeHref, { scroll: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router, closeHref, tab]);

  const d = load.kind === "detail" ? load.data : null;
  const level = d ? levelKey(d.log.level) : "info";
  return (
    <AppNamesProvider apps={apps}>
    <div className="exd-sheet lg-sheet" role="dialog" aria-modal="false" aria-labelledby={titleId}>
      <section className="exd">
        <header className="exd-head">
          <h2 id={titleId} className="exd-title">
            {d ? (
              <>
                <span className={`lg-level lg-level--${level}`}>{LEVEL_LABEL[d.log.level] ?? d.log.level}</span>
                <span className="lg-d-when">
                  <LogTime at={d.log.timestamp} />
                </span>
              </>
            ) : (
              <span>Log</span>
            )}
          </h2>
          <div className="exd-actions">
            <CopyAction className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn exd-act" icon="link" label="Copy link" ariaLabel="Copy a link to this log" text={() => window.location.href} />
            <CopyAction className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn exd-act" icon="copy" label="Copy JSON" ariaLabel="Copy this log as JSON" disabled={!d} text={() => JSON.stringify(d, null, 2)} />
            <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn exd-act" href={closeHref} scroll={false} aria-label="Close (Esc)">
              Close
            </Link>
          </div>
        </header>
        {d ? (
          <div className="lg-d-tabs" role="tablist" aria-label="Log sections">
            {(d.log.trace_id ? (["log", "request", "trace"] as const) : (["log", "request"] as const)).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`${tabsId}-${t}-tab`}
                aria-selected={tab === t}
                aria-controls={`${tabsId}-${t}`}
                className="lg-d-tab"
                onClick={() => setTab(t)}
              >
                {TAB_LABEL[t]}
                {t === "request" && d.request ? <span className="lg-d-tabsub">{d.request.status_code}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
        {d && tab === "trace" ? (
          <div className="lg-d-body" role="tabpanel" id={`${tabsId}-trace`} aria-labelledby={`${tabsId}-trace-tab`}>
            <TraceTab project={project} query={q} log={d.log} />
          </div>
        ) : d && tab === "request" ? (
          <div className="lg-d-reqwrap" role="tabpanel" id={`${tabsId}-request`} aria-labelledby={`${tabsId}-request-tab`}>
            <RequestTab project={project} log={d.log} request={d.request} onBack={() => setTab("log")} />
          </div>
        ) : (
        <div className="lg-d-body" role={d ? "tabpanel" : undefined} id={d ? `${tabsId}-log` : undefined} aria-labelledby={d ? `${tabsId}-log-tab` : undefined}>
          {load.kind === "loading" ? <p className="lg-d-note">Loading the log…</p> : null}
          {load.kind === "not_found" ? <p className="lg-d-note">This log is not stored any more, or belongs to another project.</p> : null}
          {load.kind === "error" ? (
            <p className="lg-d-note">
              The log couldn’t be loaded just now.{" "}
              <button type="button" className="lg-d-retry" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            </p>
          ) : null}
          {d ? <LogTab project={project} query={q} detail={d} apps={apps} /> : null}
        </div>
        )}
      </section>
    </div>
    </AppNamesProvider>
  );
}

/**
 * The request a log was written in. Its headers and bodies are the request's, read by the request
 * panel from `GET /requests/{id}`: never copied onto the log, so what the app's capture policy left
 * out, or the bodies retention removed, is missing here too, and the note says which.
 */
function RequestTab({ project, log: l, request: r, onBack }: { project: string; log: LogRow; request: LogRequest | null; onBack: () => void }) {
  if (!r) {
    return (
      <div className="lg-d-body">
        <p className="lg-d-note">
          {l.request_span_id
            ? "The request this log was written in is not stored: it is past the requests retention, or its path is excluded from capture."
            : l.trace_id
              ? "No request of this log’s trace is stored in this project."
              : "This log was written outside a request (a background job, a worker or startup), so there is no request to show."}
        </p>
      </div>
    );
  }
  // The panel's filters belong to the request log: they open Explore with them.
  const api: FilterApi = {
    conds: [],
    setConds: (conds) => window.location.assign(exploreUrl(project, { range: "24h", conds })),
    setWindow: (from, to) => window.location.assign(exploreUrl(project, { range: "24h", from, to, conds: [] })),
  };
  const note =
    r.capture === "sampled_out"
      ? "The SDK sampled this request out: it sent the request without headers or bodies."
      : r.capture === "not_stored"
        ? "No headers or bodies are stored for this request: the app’s capture policy leaves them out, or they are past the bodies retention."
        : r.link === "trace"
          ? "Found by the log’s trace: the SDK that wrote the log did not say which request it was in."
          : "";
  return (
    <>
      {note ? <p className="lg-d-reqnote">{note}</p> : null}
      <RequestPanel
        key={r.id}
        project={project}
        id={r.id}
        row={null}
        inList
        link={exploreUrl(project, { range: "24h", conds: [], id: r.id })}
        api={api}
        onClose={onBack}
        onMove={() => {}}
        canPrev={false}
        canNext={false}
        onShowInList={(at) => {
          const w = windowAround(at, 5);
          window.location.assign(exploreUrl(project, { range: "24h", conds: [], id: r.id, ...(w ?? {}) }));
        }}
        logs
      />
    </>
  );
}

function LogTab({ project, query: q, detail: d, apps }: { project: string; query: LogsQuery; detail: LogDetail; apps: readonly NamedApp[] }) {
  const l = d.log;
  const dropHref = canDropLikeThis(l, useCan("capture.manage").allowed) ? dropLikeThisHref(project, apps, l) : null;
  const pinned = q.pins.includes(l.id);
  const endpoint = logEndpoint(l);
  const filterHref = (raw: string) => logsHref(project, q, { filters: withFilter(q.filters, raw) });
  const facts: [string, ReactNode][] = [];
  if (l.logger_name) facts.push(["Logger", <Fact key="l" text={l.logger_name} show={filterHref(`logger:eq:${l.logger_name}`)} hide={filterHref(`logger:neq:${l.logger_name}`)} />]);
  if (endpoint) facts.push(["Request", <Fact key="r" text={endpoint} show={filterHref(`endpoint:eq:${l.endpoint_method} ${l.endpoint_path}`)} hide={filterHref(`endpoint:neq:${l.endpoint_method} ${l.endpoint_path}`)} />]);
  if (l.consumer_id) facts.push(["Consumer", <Fact key="c" text={l.consumer_name || l.consumer_id} show={filterHref(`consumer:eq:${l.consumer_id}`)} hide={filterHref(`consumer:neq:${l.consumer_id}`)} />]);
  facts.push(["Environment", <Fact key="e" text={l.environment} />]);
  if (d.release) facts.push(["Release", <Fact key="v" text={d.release} show={filterHref(`release:eq:${d.release}`)} />]);
  if (d.code) facts.push(["Code", <Fact key="f" text={`${d.code.file}${d.code.line ? `:${d.code.line}` : ""}${d.code.function ? ` in ${d.code.function}` : ""}`} />]);
  if (l.origin) facts.push(["Origin", <Fact key="o" text={l.origin} />]);
  if (l.trace_id) facts.push(["Trace", <Fact key="t" text={l.trace_id} show={filterHref(`trace_id:eq:${l.trace_id}`)} />]);
  const attrs = d.attributes ?? {};
  const tree = attrTree(attrs);
  return (
    <div className="lg-d-log">
      <nav className="lg-d-pivots" aria-label="Show this log among others">
        <Link href={timeContextHref(project, q, l)} scroll={false}>
          Logs around this time
        </Link>
        {l.trace_id ? (
          <Link href={traceContextHref(project, q, l)} scroll={false}>
            Logs of this trace
          </Link>
        ) : null}
        <Link href={logsHref(project, q, { pins: togglePin(q.pins, l.id) })} scroll={false}>
          {pinned ? "Unpin" : "Pin to the top"}
        </Link>
        {dropHref ? <Link href={dropHref}>Drop logs like this</Link> : null}
      </nav>
      <pre className="lg-d-msg">{l.message || "(empty message)"}</pre>
      {l.message_template && l.message_template !== l.message ? (
        <p className="lg-d-tmpl">
          <span>Template</span> <code>{l.message_template}</code>{" "}
          <Link href={filterHref(`template:eq:${l.message_template}`)} scroll={false}>
            Logs like this
          </Link>
        </p>
      ) : null}
      <dl className="lg-d-facts">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <h3 className="lg-d-h">Attributes</h3>
      {tree.length === 0 ? <p className="lg-d-note">This log has no attributes.</p> : <AttrList nodes={tree} project={project} query={q} depth={0} />}
      {d.stack?.exceptions.length ? (
        <>
          <h3 className="lg-d-h">Stack</h3>
          <ServerStackView stack={d.stack} project={project} />
          {d.payload ? (
            <details className="lg-d-raw">
              <summary>Raw payload</summary>
              <pre className="lg-d-payload">{d.payload}</pre>
            </details>
          ) : null}
        </>
      ) : d.payload ? (
        <>
          <h3 className="lg-d-h">Payload</h3>
          <pre className="lg-d-payload">{d.payload}</pre>
        </>
      ) : null}
    </div>
  );
}

/** A fact of the log, with Show only and Exclude links when it can be a filter. */
function Fact({ text, show, hide }: { text: string; show?: string; hide?: string }) {
  return (
    <span className="lg-d-fact">
      <code>{text}</code>
      {show || hide ? (
        <span className="lg-d-acts">
          {show ? (
            <Link href={show} scroll={false} title="Show only logs with this value">
              =
            </Link>
          ) : null}
          {hide ? (
            <Link href={hide} scroll={false} title="Exclude logs with this value">
              ≠
            </Link>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

function AttrList({ nodes, project, query: q, depth }: { nodes: AttrNode[]; project: string; query: LogsQuery; depth: number }) {
  return (
    <ul className={depth === 0 ? "lg-d-attrs" : "lg-d-attrs lg-d-attrs--nested"}>
      {nodes.map((n) => (
        <li key={n.name}>
          {n.key !== undefined ? <AttrLeaf node={n} project={project} query={q} /> : <span className="lg-d-branch">{n.name}</span>}
          {n.children.length ? <AttrList nodes={n.children} project={project} query={q} depth={depth + 1} /> : null}
        </li>
      ))}
    </ul>
  );
}

function AttrLeaf({ node: n, project, query: q }: { node: AttrNode; project: string; query: LogsQuery }) {
  const key = n.key ?? "";
  const value = n.value ?? "";
  const shown = q.cols.includes(key);
  const colHref = logsHref(project, q, { cols: shown ? q.cols.filter((c) => c !== key) : [...q.cols, key].slice(-MAX_LOG_COLUMNS) });
  return (
    <div className="lg-d-leaf">
      <span className="lg-d-key">{n.name}</span>
      <span className="lg-d-val">{value === "" ? <span className="st-quiet">(empty)</span> : value}</span>
      <span className="lg-d-acts">
        <Link href={logsHref(project, q, { filters: withFilter(q.filters, `attr.${key}:eq:${value}`) })} scroll={false} title={`Show only logs where ${key} is this value`}>
          =
        </Link>
        <Link href={logsHref(project, q, { filters: withFilter(q.filters, `attr.${key}:neq:${value}`) })} scroll={false} title={`Exclude logs where ${key} is this value`}>
          ≠
        </Link>
        <Link href={colHref} scroll={false} title={shown ? `Remove the ${key} column` : `Show ${key} as a column`}>
          {shown ? "−col" : "+col"}
        </Link>
      </span>
    </div>
  );
}

type TraceLoad = { kind: "loading" } | { kind: "logs"; rows: LogRow[]; more: boolean } | { kind: "error" };

/** The most logs of one trace the tab lists. */
const TRACE_LOGS = 500;

/**
 * Every log of the log's trace, oldest first, with how many there are and how many are errors:
 * what happened before and after it in the same request, and in the services it called.
 */
function TraceTab({ project, query: q, log: l }: { project: string; query: LogsQuery; log: LogRow }) {
  const [load, setLoad] = useState<TraceLoad>({ kind: "loading" });
  useEffect(() => {
    const ctl = new AbortController();
    const range = rangeReaching(l.timestamp) === "1h" ? "1h" : "7d";
    const sp = new URLSearchParams({ range, filter: `trace_id:eq:${l.trace_id}`, limit: String(TRACE_LOGS) });
    (async () => {
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(project)}/logs?${sp}`, { signal: ctl.signal, cache: "no-store" });
        if (res.status === 401) return window.location.reload();
        const body = (await res.json().catch(() => null)) as { ok?: boolean; logs?: LogRow[]; next_cursor?: string } | null;
        if (body?.ok) setLoad({ kind: "logs", rows: [...(body.logs ?? [])].reverse(), more: Boolean(body.next_cursor) });
        else setLoad({ kind: "error" });
      } catch (err) {
        if ((err as Error).name !== "AbortError") setLoad({ kind: "error" });
      }
    })();
    return () => ctl.abort();
  }, [project, l.trace_id, l.timestamp]);
  if (load.kind === "loading") return <p className="lg-d-note">Loading the trace’s logs…</p>;
  if (load.kind === "error") return <p className="lg-d-note">The trace’s logs couldn’t be loaded just now.</p>;
  const errors = load.rows.filter((r) => r.severity_number >= 17).length;
  return (
    <div>
      <p className="lg-d-tracehead">
        <span>
          <strong>{load.rows.length}</strong>
          {load.more ? "+" : ""} {load.rows.length === 1 ? "log" : "logs"}
        </span>
        <span className={errors ? "lg-d-err" : undefined}>
          <strong>{errors}</strong> at error or above
        </span>
        <Link href={traceContextHref(project, q, l)} scroll={false}>
          Show them in the list
        </Link>
        <Link href={projectHref(project, "traces", l.trace_id)}>Open the trace</Link>
      </p>
      <ol className="lg-d-trace">
        {load.rows.map((r) => {
          const level = levelKey(r.level);
          const here = r.id === l.id;
          return (
            <li key={r.id} className={`lg-d-trow${here ? " lg-d-trow--here" : ""}`}>
              <span className="lg-time">
                <LogTime at={r.timestamp} />
              </span>
              <span className={`lg-level lg-level--${level}`}>{LEVEL_LABEL[r.level] ?? r.level}</span>
              <Link className="lg-d-tmsg" href={logsHref(project, q, { log: r.id })} scroll={false} aria-current={here ? "true" : undefined} title={r.message}>
                {r.message}
              </Link>
              <span className="lg-d-tlog">{r.logger_name}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
