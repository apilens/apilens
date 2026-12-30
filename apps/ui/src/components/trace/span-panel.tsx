"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { windowAround } from "@/lib/explore-detail";
import { exploreUrl } from "@/lib/explore-query";
import type { LightLog, LightSpan, LogDetail, TraceSpan } from "@/lib/identity";
import {
  type AttrNode,
  type SpanUsual,
  type SpanUsualAnswer,
  attributeRows,
  attributeTree,
  errorParts,
  eventOffsetMs,
  filterAttributes,
  otherEvents,
  otherLogAttributes,
  selfTimeMs,
  spanException,
  spanKindWords,
  stackTail,
  usualComparison,
} from "@/lib/span-panel";
import { askTrace, traceApi, traceDuration } from "@/lib/trace";
import type { TraceLogAnswer, TraceSpanAnswer } from "@/lib/trace-read";
import { isFailed } from "@/lib/trace-tree";
import { spanTitle } from "@/lib/span-title";
import { askRoute } from "@/lib/traces";
import { CopyAction } from "../copy-action";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { RailIcon } from "../shell/rail-icons";
import { serviceColour } from "../traces/trace-table";
import { SpanIcon } from "./span-icon";
import "./span-panel.css";

/** Attribute search shows above this many attributes. */
const SEARCH_FROM = 8;

/** How many lines of a long span name show before "Show all". */
const NAME_LINES = 3;

/**
 * The span's whole name (a SQL statement, a URL), wrapping, up to NAME_LINES lines; a longer one
 * ends in "…" with Show all beside it, which opens the rest in place (Show less folds it again).
 */
function SpanName({ name }: { name: string }) {
  const box = useRef<HTMLHeadingElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useEffect(() => setAll(false), [name]);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && !all) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [name, all]);
  return (
    <div className="trs-name">
      <h2 ref={box} className={`trs-title${all ? " is-all" : ""}`} style={{ WebkitLineClamp: all ? "unset" : NAME_LINES }}>
        {name}
      </h2>
      {long ? (
        <button type="button" className="trs-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : "Show all"}
        </button>
      ) : null}
    </div>
  );
}

type Read = { state: "loading" | "missing" | "failed" } | { state: "ok"; span: TraceSpan };

/**
 * The span panel (as Apitally's): picked in the tree, a span's details take the timeline's place.
 * Its name, what it is, how long it took and when it started, then everything stored for it: the
 * failure, the attributes, and its events. Close (×, Esc, or the same row again) brings the bars back.
 */
export function SpanPanel({
  project,
  traceId,
  start,
  span,
  offsetMs,
  logs = [],
  focusLog = null,
  traceStartMs,
  childSpans = [],
  onClose,
}: {
  project: string;
  traceId: string;
  /** The page's start time, so the read looks where the trace is. */
  start: string;
  span: LightSpan;
  /** When the span started, from the trace's first instant. */
  offsetMs: number;
  /** The logs written in the span, oldest first; they lead the details (a failure's log first of all). */
  logs?: readonly LightLog[];
  /** A log picked in the tree: it opens in full and comes into view. */
  focusLog?: string | null;
  /** The trace's first instant (ms), for each log's "at". */
  traceStartMs: number;
  /** The span's child spans, for its self time. */
  childSpans?: readonly Pick<LightSpan, "start" | "duration_ms">[];
  onClose: () => void;
}) {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [again, setAgain] = useState(0);
  const id = span.span_id;

  useEffect(() => {
    const stop = new AbortController();
    setRead({ state: "loading" });
    askTrace<TraceSpanAnswer>(traceApi(project, traceId, `spans/${id}`, { start }), stop.signal).then((a) => {
      if (a === undefined) return;
      setRead(a === null ? { state: "failed" } : a === "missing" ? { state: "missing" } : { state: "ok", span: a.span });
    });
    return () => stop.abort();
    // `again` reads it once more.
  }, [project, traceId, id, start, again]);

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
  const self = useMemo(() => selfTimeMs(span, childSpans), [span, childSpans]);
  const explore = span.kind === "server" ? exploreUrl(project, { conds: [{ field: "trace_id", op: "eq", value: traceId }], ...(windowAround(span.start, 30) ?? {}) }) : null;

  const failed = isFailed(span);
  const full = read.state === "ok" ? read.span : null;
  const exception = full ? spanException(full) : null;
  const attrs = attributeRows(full?.attributes);
  const events = full ? otherEvents(full) : [];

  return (
    <section className="trs" aria-label={`Span ${span.name}`}>
      <header className="trs-head">
        <div className="trs-head__text">
          <h2 className="trs-short">
            <SpanIcon span={span} />
            <span className="trs-short__text">{spanTitle(span.name).title}</span>
            {failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
          </h2>
          {/* One line: what it is, how long, when, whose; self time and "usual" only when they say something. */}
          <p className="trs-meta">
            <span className="trs-meta__item">{spanKindWords(span)}</span>
            <span className="trs-meta__item">{traceDuration(span.duration_ms)}</span>
            <span className="trs-meta__item">at {traceDuration(offsetMs)}</span>
            {span.service_name ? (
              <span className="trs-meta__item">
                <span className="trs-service-dot" style={{ background: serviceColour(span.service_name) }} aria-hidden="true" />
                {span.service_name}
              </span>
            ) : null}
            {childSpans.length && self < span.duration_ms ? <span className="trs-meta__item">self {traceDuration(self)}</span> : null}
            {/* "Faster than usual" says nothing about a span that failed. */}
            {compared && usual && compared.tone !== "plain" && !failed ? (
              <Tip label={`Usual for this span: avg ${traceDuration(usual.avg_ms)}, median ${traceDuration(usual.p50_ms)}, p95 ${traceDuration(usual.p95_ms)}, from ${usual.samples.toLocaleString("en-US")} stored spans`}>
                <span className={`trs-meta__item spd-usual is-${compared.tone}`}>{compared.text}</span>
              </Tip>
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
      {/* The whole name (a statement, a URL) when the title shortened it: a quiet code box, copy inside. */}
      {spanTitle(span.name).title !== span.name.trim() ? (
        <div className="trs-code">
          <SpanName name={span.name} />
          <CopyAction className="trs-icon trs-code__copy" iconOnly label="Copy" ariaLabel="Copy the span's name" text={() => span.name} />
        </div>
      ) : null}
      <div className="trs-body">
        {read.state === "loading" ? (
          <div className="trs-rows" aria-busy="true" aria-label="Loading span details">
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
          <p className="trs-note">This span’s details aren’t stored.</p>
        ) : (
          <>
            {logs.length ? <SpanLogs project={project} traceId={traceId} logs={logs} focus={focusLog} traceStartMs={traceStartMs} /> : null}
            {(full?.status_message || exception) && !logs.some((l) => l.exception) ? (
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
              <Attributes project={project} rows={attrs} at={span.start} spanId={span.span_id} />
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
          </>
        )}
      </div>
    </section>
  );
}

/**
 * The span's logs, Explore's way: level, when, and the message, wrapping. A cut message (or an
 * exception's) reads in full on Show all, with its payload (often the stack) and attributes.
 */
function SpanLogs({ project, traceId, logs, focus, traceStartMs }: { project: string; traceId: string; logs: readonly LightLog[]; focus: string | null; traceStartMs: number }) {
  return (
    <section className="trs-logs" aria-label="Logs">
      <h3 className="trs-sub">{logs.every((l) => l.exception || /^(error|critical|fatal)/i.test(l.level)) ? (logs.length === 1 ? "Error" : "Errors") : "Logs"}</h3>
      <ul className="trs-loglist">
        {logs.map((l) => (
          <SpanLog key={l.id} project={project} traceId={traceId} log={l} focused={l.id === focus} traceStartMs={traceStartMs} />
        ))}
      </ul>
    </section>
  );
}

function SpanLog({ project, traceId, log, focused, traceStartMs }: { project: string; traceId: string; log: LightLog; focused: boolean; traceStartMs: number }) {
  const error = log.exception || /^(error|critical|fatal)/i.test(log.level);
  // An error reads in full at once (its type and stack are the point); another log only on Show all.
  const [open, setOpen] = useState(error || (focused && log.message_truncated));
  const [whole, setWhole] = useState(false);
  const [detail, setDetail] = useState<{ state: "loading" | "failed" } | { state: "ok"; log: LogDetail } | null>(null);
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    item.current?.scrollIntoView({ block: "nearest" });
  }, [focused]);
  // Read once, the first time it opens; `asked` keeps marking it loading from cancelling the read.
  const asked = useRef(false);
  useEffect(() => {
    if (!open || asked.current || !(error || log.message_truncated)) return;
    asked.current = true;
    const stop = new AbortController();
    setDetail({ state: "loading" });
    askTrace<TraceLogAnswer>(`/api/projects/${encodeURIComponent(project)}/traces/${traceId}/logs/${encodeURIComponent(log.id)}`, stop.signal).then((a) => {
      if (a === undefined) return;
      setDetail(a && a !== "missing" ? { state: "ok", log: a.log } : { state: "failed" });
    });
    return () => {
      // A read cut short (the log closed, or React running the effect twice) is asked again.
      stop.abort();
      asked.current = false;
    };
  }, [open, error, project, traceId, log.id, log.message_truncated]);
  const at = Date.parse(log.timestamp) - traceStartMs;
  const when = Number.isFinite(at) ? <span className="trs-log__at">at {traceDuration(Math.max(0, at))}</span> : null;
  const full = detail?.state === "ok" ? detail.log : null;
  const message = full ? full.log.message : log.message;

  if (error) {
    // One card: the exception's type and message, then where it broke (the stack's last lines).
    const parts = errorParts(message, full?.attributes);
    const stack = full?.payload?.trim() || full?.attributes?.["exception.stacktrace"]?.trim() || "";
    const tail = stack ? stackTail(stack) : null;
    const rest = otherLogAttributes(full?.attributes);
    return (
      <li ref={item} className={`trs-errcard${focused ? " is-focused" : ""}`}>
        <div className="trs-errcard__head">
          <p className="trs-errcard__type">{parts.type || log.level.toUpperCase()}</p>
          {when}
        </div>
        {parts.message ? <p className="trs-errcard__msg">{parts.message}</p> : null}
        {detail?.state === "loading" ? <p className="trs-note">Loading the stack trace…</p> : null}
        {detail?.state === "failed" ? <p className="trs-note is-error">Couldn’t load the stack trace.</p> : null}
        {tail ? (
          <>
            {tail.folded > 0 ? (
              <button type="button" className="trs-more" aria-expanded={whole} onClick={() => setWhole((v) => !v)}>
                {whole ? "Show where it broke only" : `Show full trace (${tail.folded} more lines)`}
              </button>
            ) : null}
            <pre className="trs-errcard__stack">{whole ? stack : tail.shown}</pre>
          </>
        ) : null}
        {rest.length ? (
          <dl className="trs-rows trs-errcard__rows">
            {rest.map(([k, v]) => (
              <div key={k} className="trs-row">
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </li>
    );
  }

  const tone = /^warn/i.test(log.level) ? "is-warn" : "";
  return (
    <li ref={item} className={`trs-log${focused ? " is-focused" : ""}`}>
      <p className="trs-log__head">
        <span className={`trs-log__level ${tone}`}>{log.level.toUpperCase()}</span>
        {when}
      </p>
      <p className="trs-log__msg">{message}</p>
      {log.message_truncated ? (
        <button type="button" className="trs-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? (detail?.state === "loading" ? "Loading…" : "Show less") : "Show all"}
        </button>
      ) : null}
    </li>
  );
}

/**
 * The span's attributes as a tree grouped by their dotted prefix (db › name), each group folding;
 * a search over keys and values above SEARCH_FROM of them. Hovering a row offers Copy, and Find
 * traces for a value that names spans (a statement, a route).
 */
function Attributes({ rows, spanId }: { project: string; rows: [string, string][]; at: string; spanId: string }) {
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
      <h3 className="trs-sub">Attributes</h3>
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
