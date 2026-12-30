"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LightLog, LightSpan, LogDetail, TraceSpan } from "@/lib/identity";
import { attributeRows, eventOffsetMs, otherEvents, spanException, spanKindWords } from "@/lib/span-panel";
import { askTrace, traceApi, traceDuration } from "@/lib/trace";
import type { TraceLogAnswer, TraceSpanAnswer } from "@/lib/trace-read";
import { isFailed } from "@/lib/trace-tree";
import { Icon } from "../icons";
import { serviceColour } from "../traces/trace-table";
import { SpanIcon } from "./span-icon";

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

  const failed = isFailed(span);
  const full = read.state === "ok" ? read.span : null;
  const exception = full ? spanException(full) : null;
  const attrs = attributeRows(full?.attributes);
  const events = full ? otherEvents(full) : [];

  return (
    <section className="trs" aria-label={`Span ${span.name}`}>
      <header className="trs-head">
        <div className="trs-head__text">
          <SpanName name={span.name} />
          <p className="trs-meta">
            <span className="trs-meta__item">
              <SpanIcon span={span} />
              {spanKindWords(span)}
            </span>
            <span className="trs-meta__item">{traceDuration(span.duration_ms)}</span>
            <span className="trs-meta__item">at {traceDuration(offsetMs)}</span>
            {span.service_name ? (
              <span className="trs-meta__item">
                <span className="trs-service-dot" style={{ background: serviceColour(span.service_name) }} aria-hidden="true" />
                {span.service_name}
              </span>
            ) : null}
            {failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
          </p>
        </div>
        <button type="button" className="trs-close" aria-label="Close span details" title="Close (Esc)" onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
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
            {full?.status_message || exception ? (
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
              <dl className="trs-rows" aria-label="Attributes">
                {attrs.map(([k, v]) => (
                  <div key={k} className="trs-row">
                    <dt>{k}</dt>
                    <dd>{v === "" ? <span className="trs-empty">empty</span> : v}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="trs-note">No attributes were stored for this span.</p>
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
      <h3 className="trs-sub">Logs</h3>
      <ul className="trs-loglist">
        {logs.map((l) => (
          <SpanLog key={l.id} project={project} traceId={traceId} log={l} focused={l.id === focus} traceStartMs={traceStartMs} />
        ))}
      </ul>
    </section>
  );
}

function SpanLog({ project, traceId, log, focused, traceStartMs }: { project: string; traceId: string; log: LightLog; focused: boolean; traceStartMs: number }) {
  const more = log.message_truncated || log.exception;
  const [open, setOpen] = useState(focused && more);
  const [detail, setDetail] = useState<{ state: "loading" | "failed" } | { state: "ok"; log: LogDetail } | null>(null);
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) {
      setOpen(more);
      item.current?.scrollIntoView({ block: "nearest" });
    }
  }, [focused, more]);
  // Read once, the first time it opens; `asked` keeps marking it loading from cancelling the read.
  const asked = useRef(false);
  useEffect(() => {
    if (!open || asked.current) return;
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
  }, [open, project, traceId, log.id]);
  const at = Date.parse(log.timestamp) - traceStartMs;
  const tone = /^(error|critical|fatal)/i.test(log.level) ? "is-error" : /^warn/i.test(log.level) ? "is-warn" : "";
  const whole = detail?.state === "ok" ? detail.log : null;
  const attrs = attributeRows(whole?.attributes ?? undefined);
  return (
    <li ref={item} className={`trs-log${focused ? " is-focused" : ""}`}>
      <p className="trs-log__head">
        <span className={`trs-log__level ${tone}`}>{log.level.toUpperCase()}</span>
        {Number.isFinite(at) ? <span className="trs-event__at">at {traceDuration(Math.max(0, at))}</span> : null}
      </p>
      <p className="trs-log__msg">{whole ? whole.log.message : log.message}</p>
      {open && whole?.payload ? <pre className="trs-stack">{whole.payload}</pre> : null}
      {open && attrs.length ? (
        <dl className="trs-rows">
          {attrs.map(([k, v]) => (
            <div key={k} className="trs-row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {open && detail?.state === "failed" ? <p className="trs-note is-error">Couldn’t load the whole log.</p> : null}
      {more ? (
        <button type="button" className="trs-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? (detail?.state === "loading" ? "Loading…" : "Show less") : "Show all"}
        </button>
      ) : null}
    </li>
  );
}
