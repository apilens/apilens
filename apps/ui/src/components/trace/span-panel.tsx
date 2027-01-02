"use client";

import Link from "next/link";
import { type ReactNode, memo, useEffect, useMemo, useRef, useState } from "react";
import { windowAround } from "@/lib/explore-detail";
import { exploreUrl } from "@/lib/explore-query";
import type { LightLog, LightSpan, TraceSpan, TraceSpanLink } from "@/lib/identity";
import {
  type AttrNode,
  type SpanUsual,
  type SpanUsualAnswer,
  attributeRows,
  attributeTree,
  eventOffsetMs,
  filterAttributes,
  otherEvents,
  preciseMs,
  spanException,
  spanKindWords,
  usualComparison,
} from "@/lib/span-panel";
import { traceHref } from "@/lib/routes";
import { type LoadedSpans, exceptionAbove, linkTarget } from "@/lib/span-details";
import { askTrace, shortTraceId, traceApi, traceDuration } from "@/lib/trace";
import type { TraceSpanAnswer } from "@/lib/trace-read";
import { isFailed } from "@/lib/trace-tree";
import { spanTitle } from "@/lib/span-title";
import { isBrowserCall } from "@/lib/trace-vitals";
import { askRoute } from "@/lib/traces";
import { CopyAction } from "../copy-action";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { RailIcon } from "../shell/rail-icons";
import { serviceColour } from "../traces/trace-table";
import { LogEntry, isErrorLog } from "./log-entry";
import { SpanIcon } from "./span-icon";
import "./span-panel.css";

/** The logs listed before "Show all". */
const SHORT_LIST = 50;
/** Attribute search shows above this many attributes. */
const SEARCH_FROM = 8;

/** A log picked in the tree; `n` counts the picks, so that the same one can be picked again. */
export interface PickedLog {
  key: string;
  n: number;
}
/** A log by the key of its row, which differs also when the API lists one log twice. */
export interface KeyedLog {
  key: string;
  log: LightLog;
}

type Read = { state: "loading" | "missing" | "failed" } | { state: "ok"; span: TraceSpan };

/**
 * The span panel (as Apitally's): picked in the tree, a span's details take the timeline's place.
 * Its name, what it is, how long it took and when it started, then everything stored for it: its
 * logs, the failure, the attributes, its events and its links. Close (×, Esc, or the same row again) brings the bars back.
 * Memoised, because the waterfall beside it renders on every scroll.
 */
export const SpanPanel = memo(function SpanPanel({
  project,
  traceId,
  start,
  span,
  logs = [],
  focusLog = null,
  traceStartMs,
  tree,
  onSelect,
  onClose,
}: {
  project: string;
  traceId: string;
  /** The page's start time, so the read looks where the trace is. */
  start: string;
  span: LightSpan;
  /** The logs written in the span, oldest first; they lead the details (a failure's log first of all). */
  logs?: readonly KeyedLog[];
  /** A log picked in the tree: it opens in full and comes into view. */
  focusLog?: PickedLog | null;
  /** The trace's first instant (ms), for each log's "at". */
  traceStartMs: number;
  /** The loaded spans, for the exception above and the names of linked spans. */
  tree: LoadedSpans;
  /** Shows another span of the tree, and moves the focus to its row. */
  onSelect: (spanId: string) => void;
  onClose: () => void;
}) {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [again, setAgain] = useState(0);
  const id = span.span_id;
  // The browser's call at the top of a browser trace has no stored details to read.
  const browserCall = isBrowserCall(span);

  useEffect(() => {
    if (browserCall) {
      setRead({ state: "missing" });
      return;
    }
    const stop = new AbortController();
    setRead({ state: "loading" });
    askTrace<TraceSpanAnswer>(traceApi(project, traceId, `spans/${id}`, { start }), stop.signal).then((a) => {
      if (a === undefined) return;
      setRead(a === null ? { state: "failed" } : a === "missing" ? { state: "missing" } : { state: "ok", span: a.span });
    });
    return () => stop.abort();
    // `again` reads it once more.
  }, [project, traceId, id, start, again, browserCall]);

  // How this span usually runs: the same service and name over the day around it.
  const [usual, setUsual] = useState<SpanUsual | null | undefined>(undefined);
  useEffect(() => {
    const stop = new AbortController();
    setUsual(undefined);
    const q = new URLSearchParams({ service: span.service_name, name: span.name, kind: span.kind, at: span.start });
    askRoute<SpanUsualAnswer>(`/api/projects/${encodeURIComponent(project)}/traces/span-usual?${q}`, stop.signal).then((a) => {
      if (a !== undefined) setUsual(a ? a.usual : null);
    });
    return () => stop.abort();
  }, [project, span.service_name, span.name, span.kind, span.start]);
  const compared = usual ? usualComparison(span.duration_ms, usual.avg_ms, usual.samples) : null;
  const explore = span.kind === "server" ? exploreUrl(project, { conds: [{ field: "trace_id", op: "eq", value: traceId }], ...(windowAround(span.start, 30) ?? {}) }) : null;

  const failed = isFailed(span);
  const full = read.state === "ok" ? read.span : null;
  const exception = full ? spanException(full) : null;
  const attrs = attributeRows(full?.attributes);
  const events = full ? otherEvents(full) : [];
  const above = exceptionAbove(tree, id);

  return (
    <section className="trs" aria-label={`Span ${span.name}`}>
      <header className="trs-head">
        <div className="trs-head__text">
          <h2 className="trs-short" title={span.name}>
            {/* The icon says what the span is; its words are its tooltip. */}
            <span className="trs-short__icon" title={spanKindWords(span)}>
              <SpanIcon span={span} />
            </span>
            <span className="trs-short__text">{spanTitle(span.name).title}</span>
            {failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
          </h2>
          {/* One line: what it is, how long, when, whose; self time and "usual" only when they say something. */}
          {/* One line: how long it took (tinted only when much slower than usual, the numbers on hover) and whose it is. */}
          <p className="trs-meta">
            {compared && usual && compared.tone !== "plain" && compared.tone !== "good" && !failed ? (
              <Tip label={`${compared.text}: usually ${traceDuration(usual.avg_ms)} on average (median ${traceDuration(usual.p50_ms)}, p95 ${traceDuration(usual.p95_ms)}, ${usual.samples.toLocaleString("en-US")} stored spans)`}>
                <span className={`trs-meta__item trs-meta__took spd-usual is-${compared.tone}`}>{preciseMs(span.duration_ms)}</span>
              </Tip>
            ) : (
              <span className="trs-meta__item trs-meta__took" title="How long the span took">
                {preciseMs(span.duration_ms)}
              </span>
            )}
            {span.service_name ? (
              <span className="trs-meta__item">
                <span className="trs-service-dot" style={{ background: serviceColour(span.service_name) }} aria-hidden="true" />
                {span.service_name}
              </span>
            ) : null}
          </p>
        </div>
        <div className="trs-head__actions">
          {explore ? (
            <Tip label="Open request in Explore">
              <Link className="trs-icon" href={explore} prefetch={false} aria-label="Open request in Explore">
                <RailIcon name="api" className="cp-ic" />
              </Link>
            </Tip>
          ) : null}
          <button type="button" className="trs-icon" aria-label="Close span details" title="Close (Esc)" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
      </header>
      <div className="trs-body">
        {/* Both come with the tree, so they stand whatever the read of the span gives. */}
        {above ? (
          <p className="trs-above">
            <span title={above.name}>An exception is stored on {spanTitle(above.name).title || "an unnamed span"}.</span>{" "}
            <button type="button" className="trs-more" onClick={() => onSelect(above.id)}>
              Open that span
            </button>
          </p>
        ) : null}
        {logs.length ? <SpanLogs project={project} traceId={traceId} logs={logs} focus={focusLog} traceStartMs={traceStartMs} /> : null}
        {read.state === "loading" ? (
          <div className="trs-rows" role="status" aria-busy="true" aria-label="Loading span details">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="trs-row">
                <span className="trp-bone" style={{ width: 96 }} />
                <span className="trp-bone" style={{ width: 160 + i * 24 }} />
              </div>
            ))}
          </div>
        ) : read.state === "failed" ? (
          <p className="trs-note is-error" role="alert">
            Couldn’t load this span’s details.{" "}
            <button type="button" className="exf-link" onClick={() => setAgain((n) => n + 1)}>
              Try again
            </button>
          </p>
        ) : read.state === "missing" ? (
          <p className="trs-note">{browserCall ? "The page made this call; the browser recorded when it started and how long it waited for the answer." : "This span’s details aren’t stored."}</p>
        ) : (
          <>
            {(full?.status_message || exception) && !logs.some(({ log }) => log.exception) ? (
              <div className="trs-error" role="group" aria-label="Failure">
                {exception?.type || exception?.message ? (
                  <p className="trs-error__head">
                    {exception.type ? <strong>{exception.type}</strong> : null}
                    {exception.type && exception.message ? ": " : null}
                    {exception.message}
                  </p>
                ) : null}
                {full?.status_message && full.status_message !== exception?.message ? <p className="trs-error__head">{full.status_message}</p> : null}
                {exception?.stack ? <pre className="trs-stack">{exception.stack}</pre> : null}
              </div>
            ) : null}
            {attrs.length ? (
              <Attributes rows={attrs} spanId={span.span_id} />
            ) : (
              null
            )}
            {events.length ? (
              <>
                <h3 className="trs-sub">Events</h3>
                <ul className="trs-events">
                  {events.map((ev, i) => {
                    const at = eventOffsetMs(span.start, ev);
                    const rows = attributeRows(ev.attributes);
                    return (
                      <li key={`${ev.time}-${i}`} className="trs-event">
                        <p className="trs-event__head">
                          <span>{ev.name}</span>
                          {at !== null ? <span className="trs-event__at">at {traceDuration(at)}</span> : null}
                        </p>
                        {rows.length ? (
                          <dl className="trs-rows">
                            {rows.map(([k, v]) => (
                              <div key={k} className="trs-row">
                                <dt>{k}</dt>
                                <dd>{v}</dd>
                              </div>
                            ))}
                          </dl>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}
            <Links project={project} traceId={traceId} links={full?.links ?? []} tree={tree} onSelect={onSelect} />
          </>
        )}
      </div>
    </section>
  );
});

/** The span's logs, oldest first: the first ones, or all of them once asked for or when a later one is picked. */
function SpanLogs({ project, traceId, logs, focus, traceStartMs }: { project: string; traceId: string; logs: readonly KeyedLog[]; focus: PickedLog | null; traceStartMs: number }) {
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const past = logs.findIndex((l) => l.key === focus?.key) >= SHORT_LIST;
  // It stays long once a later log was picked, so that the log stays in it.
  useEffect(() => {
    if (past) setAll(true);
  }, [past]);
  const short = !all && !past && logs.length > SHORT_LIST;
  // "Show all" goes away with its press: the first log it brought takes the focus.
  const pressed = useRef(false);
  useEffect(() => {
    if (!all || !pressed.current) return;
    pressed.current = false;
    (list.current?.children[SHORT_LIST] as HTMLElement | undefined)?.focus({ preventScroll: true });
  }, [all]);
  return (
    <section className="trs-logs" aria-label="Logs">
      <h3 className="trs-sub">{logs.every(({ log }) => isErrorLog(log)) ? (logs.length === 1 ? "Error" : "Errors") : "Logs"}</h3>
      <ul className="trs-loglist" ref={list}>
        {(short ? logs.slice(0, SHORT_LIST) : logs).map(({ key, log }) => (
          <LogEntry key={key} project={project} traceId={traceId} log={log} focused={key === focus?.key} picked={focus?.n} traceStartMs={traceStartMs} />
        ))}
      </ul>
      {short ? (
        <p className="trs-note">
          <button
            type="button"
            className="trs-more"
            onClick={() => {
              pressed.current = true;
              setAll(true);
            }}
          >
            Show all {logs.length.toLocaleString("en-US")} logs
          </button>
        </p>
      ) : null}
    </section>
  );
}

/** The spans this one links to: in this trace to choose, in another one to go to. */
function Links({ project, traceId, links, tree, onSelect }: { project: string; traceId: string; links: readonly TraceSpanLink[]; tree: LoadedSpans; onSelect: (spanId: string) => void }) {
  const each = [...new Map(links.map((l) => [`${l.trace_id} ${l.span_id}`, l])).entries()];
  if (!each.length) return null;
  return (
    <section aria-label="Links">
      <h3 className="trs-sub">Links</h3>
      <ul className="trs-links">
        {each.map(([key, link]) => {
          const target = linkTarget(link, traceId, tree);
          return (
            <li key={key}>
              {target.to === "span" ? (
                <button type="button" className="trs-more" title={target.name} onClick={() => onSelect(target.spanId)}>
                  {spanTitle(target.name).title || "Unnamed span"}
                </button>
              ) : target.to === "trace" ? (
                <Link className="trs-more" href={traceHref(project, target.traceId, { span: target.spanId })} prefetch={false} title={`Span ${target.spanId} of trace ${target.traceId}`}>
                  Span {target.spanId} of trace {shortTraceId(target.traceId)}
                </Link>
              ) : (
                <span>Span {target.spanId}, not among the spans shown</span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The span's attributes as a tree grouped by their dotted prefix (db › name), each group folding;
 * a search over keys and values above SEARCH_FROM of them. Hovering a row offers Copy, and Find
 * traces for a value that names spans (a statement, a route).
 */
function Attributes({ rows, spanId }: { rows: [string, string][]; spanId: string }) {
  const [needle, setNeedle] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const shown = filterAttributes(rows, needle);
  const tree = useMemo(() => attributeTree(shown), [shown]);
  const toggle = (path: string) =>
    setClosed((c) => {
      const next = new Set(c);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const draw = (nodes: AttrNode[], depth: number): ReactNode =>
    nodes.map((n) =>
      n.type === "group" ? (
        <li key={n.path} className="spd-group">
          <button type="button" className="spd-group__head" style={{ paddingLeft: depth * 14 }} aria-expanded={!closed.has(n.path) || needle !== ""} onClick={() => toggle(n.path)}>
            <Icon name={!closed.has(n.path) || needle !== "" ? "chevronDown" : "chevronRight"} />
            {n.name}
          </button>
          {!closed.has(n.path) || needle !== "" ? <ul className="spd-tree">{draw(n.children, depth + 1)}</ul> : null}
        </li>
      ) : (
        <li key={n.path} className="spd-attr">
          <span className="spd-attr__key" style={{ paddingLeft: depth * 14 + 18 }} title={n.path}>
            {n.name}
          </span>
          <span className="spd-attr__value">{n.value === "" ? <span className="trs-empty">empty</span> : n.value}</span>
          <span className="spd-attr__actions">
            <CopyAction className="spd-copy" iconOnly label="Copy" ariaLabel={`Copy ${n.path}`} text={() => n.value} />
          </span>
        </li>
      ),
    );
  return (
    <section className="spd-attrs" aria-label="Attributes">
      <div className="spd-attr spd-attr--id">
        <span className="spd-attr__key">span id</span>
        <span className="spd-attr__value">{spanId}</span>
        <span className="spd-attr__actions">
          <CopyAction className="spd-copy" iconOnly label="Copy" ariaLabel="Copy the span ID" text={() => spanId} />
        </span>
      </div>
      {rows.length > SEARCH_FROM ? (
        <label className="ah-search spd-search">
          <Icon name="search" />
          <input type="search" placeholder="Search attributes" aria-label="Search attributes" value={needle} onChange={(e) => setNeedle(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
      ) : null}
      {tree.length ? <ul className="spd-tree spd-tree--top">{draw(tree, 0)}</ul> : <p className="trs-note">No attribute matches.</p>}
    </section>
  );
}
