"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { LogDetail } from "@/lib/identity";
import { type AttrNode, LEVEL_LABEL, type LogsQuery, MAX_LOG_COLUMNS, attrTree, levelKey, logDetailPath, logEndpoint, logsHref, withFilter } from "@/lib/logs";
import { CopyAction } from "../explore/copy-action";
import { LogTime } from "./log-time";
import "../explore/explore.css";

type Load = { kind: "loading" } | { kind: "detail"; data: LogDetail } | { kind: "not_found" } | { kind: "error" };

/**
 * The Logs drawer (ADR 0025): one log read from `GET /logs/{id}`, in the sheet the request drawer
 * uses. The header names the level and time, with Copy link, Copy as JSON and Close (Esc). The
 * Log tab holds the full message, the template it was written from, where it came from, and its
 * attributes as a tree; each value can become a filter, an exclusion or a column of the list.
 */
export function LogDrawer({ project, query: q }: { project: string; query: LogsQuery }) {
  const router = useRouter();
  const id = q.log;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const titleId = useId();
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
      if (e.key === "Escape" && !e.defaultPrevented) router.push(closeHref, { scroll: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router, closeHref]);

  const d = load.kind === "detail" ? load.data : null;
  const level = d ? levelKey(d.log.level) : "info";
  return (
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
        <div className="lg-d-body">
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
          {d ? <LogTab project={project} query={q} detail={d} /> : null}
        </div>
      </section>
    </div>
  );
}

function LogTab({ project, query: q, detail: d }: { project: string; query: LogsQuery; detail: LogDetail }) {
  const l = d.log;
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
      {d.payload ? (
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
