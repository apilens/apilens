"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LightLog, LogDetail } from "@/lib/identity";
import { logFacts } from "@/lib/span-details";
import { attributeRows } from "@/lib/span-panel";
import { useTimeZone } from "@/lib/time-zone-context";
import { askTrace, traceApi, traceDuration } from "@/lib/trace";
import type { TraceLogAnswer } from "@/lib/trace-read";
import { ExceptionView } from "../explore/exception-view";

type Read = { state: "idle" | "loading" | "missing" | "failed" } | { state: "ok"; log: LogDetail };

/** Whether a log is shown as an error, which reads in full at once. */
export const isErrorLog = (log: Pick<LightLog, "exception" | "level">): boolean => log.exception || /^(error|critical|fatal)/i.test(log.level);

/**
 * One log in the panel, Explore's way: its level, when, and the message, wrapping. "Show details"
 * reads the rest of it once: the whole message, its exact time, logger and place in the code, its
 * attributes and its payload. An error is read at once and shown as an exception.
 */
export function LogEntry({
  project,
  traceId,
  log,
  focused,
  picked,
  traceStartMs,
}: {
  project: string;
  traceId: string;
  log: LightLog;
  /** Picked in the tree, or alone in its panel: opens, comes into view and is marked. */
  focused: boolean;
  /** Changes with each pick, so that picking a log whose details were hidden opens it again. */
  picked?: number;
  /** The trace's first instant in ms, for the "at" of the log. */
  traceStartMs: number;
}) {
  const error = isErrorLog(log);
  const [open, setOpen] = useState(error || focused);
  const [read, setRead] = useState<Read>({ state: "idle" });
  const [again, setAgain] = useState(0);
  const item = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    item.current?.scrollIntoView({ block: "nearest" });
  }, [focused, picked]);
  /** Answered, with the log or that it is gone: opening it again reads nothing. */
  const answered = useRef(false);
  useEffect(() => {
    if (!open || answered.current) return;
    const stop = new AbortController();
    setRead({ state: "loading" });
    askTrace<TraceLogAnswer>(traceApi(project, traceId, `logs/${encodeURIComponent(log.id)}`), stop.signal).then((a) => {
      if (a === undefined) return;
      answered.current = a !== null;
      setRead(a === null ? { state: "failed" } : a === "missing" ? { state: "missing" } : { state: "ok", log: a.log });
    });
    return () => stop.abort();
    // `again` reads it once more.
  }, [open, again, project, traceId, log.id]);

  const at = Date.parse(log.timestamp) - traceStartMs;
  const when = Number.isFinite(at) ? <span className="trs-log__at">at {traceDuration(Math.max(0, at))}</span> : null;
  const full = read.state === "ok" ? read.log : null;
  const message = full ? full.log.message : log.message;
  const tryAgain = (
    <button type="button" className="trs-more" onClick={() => setAgain((n) => n + 1)}>
      Try again
    </button>
  );

  if (error) {
    // The shared exception view: type and message, tags, the app's own frames with their code.
    const stack = full?.payload?.trim() || full?.attributes?.["exception.stacktrace"]?.trim() || message;
    return (
      <li ref={item} className={`trs-errcard${focused ? " is-focused" : ""}`}>
        <ExceptionView payload={stack} attributes={full?.attributes} aside={when} expandable />
        {read.state === "loading" ? (
          <p className="trs-note" role="status">
            Loading the stack trace…
          </p>
        ) : read.state === "missing" ? (
          <p className="trs-note" role="status">
            The stack trace is no longer stored.
          </p>
        ) : read.state === "failed" ? (
          <p className="trs-note is-error" role="alert">
            Couldn’t load the stack trace. {tryAgain}
          </p>
        ) : null}
      </li>
    );
  }

  return (
    <li ref={item} className={`trs-log${focused ? " is-focused" : ""}`}>
      <p className="trs-log__head">
        <span className={`trs-log__level${/^warn/i.test(log.level) ? " is-warn" : ""}`}>{log.level.toUpperCase()}</span>
        {when}
      </p>
      <p className="trs-log__msg">{open ? message : log.message}</p>
      <button type="button" className="trs-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? "Hide details" : "Show details"}
      </button>
      {!open ? null : full ? (
        <LogDetails log={full} cut={log.message_truncated} />
      ) : read.state === "missing" ? (
        <p className="trs-note" role="status">
          This log is no longer stored.
        </p>
      ) : read.state === "failed" ? (
        <p className="trs-note is-error" role="alert">
          Couldn’t load this log. {tryAgain}
        </p>
      ) : (
        <p className="trs-note" role="status">
          Loading the log…
        </p>
      )}
    </li>
  );
}

/** Everything stored with a log, all of it as text. `cut`: the list had only the start of its message. */
function LogDetails({ log, cut }: { log: LogDetail; cut: boolean }) {
  const facts = logFacts(log, useTimeZone());
  const attributes = attributeRows(log.attributes);
  // The time alone says nothing that the entry did not say before.
  const nothing = facts.every(([label]) => label === "Time") && attributes.length === 0 && !log.payload && !cut;
  return (
    <>
      <dl className="trs-rows">
        {facts.map(([label, value]) => (
          <div key={label} className="trs-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {attributes.length > 0 ? (
        <dl className="trs-rows" aria-label="Log attributes">
          {attributes.map(([key, value]) => (
            <div key={key} className="trs-row">
              <dt>{key}</dt>
              <dd>{value === "" ? <span className="trs-empty">empty</span> : value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {log.payload ? <Payload text={log.payload} /> : null}
      {nothing ? <p className="trs-note">Nothing more is stored for this log.</p> : null}
    </>
  );
}

/** The payload scrolls with the arrow keys, which the traces list would take to change the trace. */
function Payload({ text }: { text: string }) {
  // The list listens on the document itself, where React's own `stopPropagation` comes too late.
  const keep = useCallback((el: HTMLPreElement | null) => {
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") e.stopPropagation();
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, []);
  return (
    <pre ref={keep} className="trs-stack" tabIndex={0} role="region" aria-label="Payload">
      {text}
    </pre>
  );
}
