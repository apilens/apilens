"use client";

import Link from "next/link";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { LightLog, LightSpan, LogDetail, TraceRequest, TraceSpan } from "@/lib/identity";
import { formatExact, levelTone } from "@/lib/request-detail";
import { traceHref } from "@/lib/routes";
import { frameLocation, parseException } from "@/lib/stack-trace";
import { useTimeZone } from "@/lib/time-zone-context";
import { type TraceAsk, requestHref, traceDuration } from "@/lib/trace";
import { type SpanException, exceptionAbove, exceptionTitle, hasFailedChild, isExceptionEvent, lostException, shownFrames, spanExceptions } from "@/lib/trace-span";
import { type TraceTree, instantMs, isFailed } from "@/lib/trace-tree";
import { CopyAction } from "../copy-action";
import { FilterIcon } from "../explore/filter-icons";
import { KvTable } from "../explore/request-panel";
import { Icon } from "../icons";
import "../explore/explore.css";
import "./span-drawer.css";

/** The logs listed before "Show all". */
const SHORT_LIST = 50;

type Read<T> = { state: "loading" | "missing" | "failed" } | { state: "ok"; data: T };
const LOADING = { state: "loading" } as const;

export interface Reads<T> {
  of: (key: string) => Read<T>;
  /** Reads `key` unless it is here or on its way; one that failed is read again. */
  want: (key: string, ask: (signal: AbortSignal) => Promise<TraceAsk<T>>) => void;
}

/**
 * Reads kept until the person leaves the page: what was opened once opens again without a read,
 * and an answer that arrives after another one was opened is kept for its own.
 */
export function useReads<T>(): Reads<T> {
  const [reads, setReads] = useState<ReadonlyMap<string, Read<T>>>(() => new Map());
  const started = useRef(new Set<string>());
  const stop = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      stop.current?.abort();
      stop.current = null;
      started.current.clear();
    },
    [],
  );
  const want = useCallback<Reads<T>["want"]>((key, ask) => {
    if (started.current.has(key)) return;
    started.current.add(key);
    const put = (r: Read<T>) => setReads((m) => new Map(m).set(key, r));
    put(LOADING);
    stop.current ??= new AbortController();
    ask(stop.current.signal).then((a) => {
      if (a === undefined) return;
      if (a !== null && a !== "missing") return put({ state: "ok", data: a });
      started.current.delete(key);
      put({ state: a === null ? "failed" : "missing" });
    });
  }, []);
  return useMemo(() => ({ of: (key) => reads.get(key) ?? LOADING, want }), [reads, want]);
}

/** What the drawer shows: a span, maybe with one of its logs open, or a log that has no span on screen. `n` counts the logs opened from the tree. */
export interface Shown {
  span: string;
  log: string;
  n: number;
}

/** An instant as its distance from the start of the trace: `+1.25 s`. */
function fromStart(tree: TraceTree, iso: string): string {
  const ms = instantMs(iso) - tree.startMs;
  return `${ms < 0 ? "−" : "+"}${traceDuration(Math.abs(ms))}`;
}

type SpanFacts = Pick<LightSpan, "name" | "duration_ms" | "start" | "status" | "kind" | "service_name">;

/**
 * The details beside the waterfall (Figma 641:1583): one span, or one log without a span. What the
 * list already knows shows at once; the rest is read, and a failure leaves the waterfall as it is.
 */
export function SpanDrawer({
  project,
  traceId,
  start,
  tree,
  logs,
  cut,
  requests,
  shown,
  spans,
  fullLogs,
  askSpan,
  askLog,
  onSelect,
  onClose,
}: {
  project: string;
  traceId: string;
  /** The page's start time, for a span that is not in the list. */
  start: string;
  tree: TraceTree;
  logs: readonly LightLog[];
  /** Whether the list was cut at its limit. */
  cut: boolean;
  requests: readonly TraceRequest[];
  shown: Shown;
  spans: Reads<TraceSpan>;
  fullLogs: Reads<LogDetail>;
  askSpan: (spanId: string, start: string, signal: AbortSignal) => Promise<TraceAsk<TraceSpan>>;
  askLog: (logId: string, signal: AbortSignal) => Promise<TraceAsk<LogDetail>>;
  onSelect: (spanId: string) => void;
  onClose: () => void;
}) {
  const id = shown.span;
  const listed = tree.spans.get(id)?.span;
  const own = useMemo(() => (id ? logs.filter((l) => l.span_id === id) : []), [logs, id]);
  const wantLog = useCallback((logId: string) => fullLogs.want(logId, (signal) => askLog(logId, signal)), [fullLogs.want, askLog]);
  const wantSpan = useCallback(() => {
    if (id) spans.want(id, (signal) => askSpan(id, listed?.start ?? start, signal));
  }, [id, listed, start, spans.want, askSpan]);
  useEffect(wantSpan, [wantSpan]);
  // The first exception's stack trace, which only its log has, is read with the details.
  const raised = own.find((l) => l.exception)?.id;
  useEffect(() => {
    if (raised) wantLog(raised);
  }, [raised, wantLog]);

  const details = id ? spans.of(id) : null;
  const full = details?.state === "ok" ? details.data : null;
  const facts: SpanFacts | undefined = listed ?? full ?? undefined;
  const loose = id ? undefined : logs.find((l) => l.id === shown.log);
  const request = requests.find((r) => id !== "" && r.span_id === id);
  const box = useRef<HTMLElement>(null);
  const title = id ? (facts?.name ?? "Span") : "Log";

  return (
    <section
      className="trd"
      aria-label="Span details"
      ref={box}
      // Text in here can be clicked, and Escape still closes the details.
      tabIndex={-1}
      onClick={() => {
        // A button that goes away with its press, such as "Try again", leaves the focus here.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) box.current?.focus({ preventScroll: true });
        });
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.stopPropagation();
        onClose();
      }}
    >
      <header className="trd-head">
        <div className="trd-head__row">
          <h2 title={title}>{title}</h2>
          <button type="button" className="ah-x" aria-label="Close span details" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        {facts ? (
          <dl className="trd-facts">
            <Fact name="Duration">{traceDuration(facts.duration_ms)}</Fact>
            <Fact name="Starts at">{fromStart(tree, facts.start)}</Fact>
            <Fact name="Status" error={isFailed(facts)}>
              {isFailed(facts) ? "Failed" : "OK"}
            </Fact>
            <Fact name="Kind">{facts.kind || "–"}</Fact>
            <Fact name="Service">{facts.service_name || "–"}</Fact>
          </dl>
        ) : null}
        {request ? (
          <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={requestHref(project, request)}>
            Open request in Explore
          </Link>
        ) : null}
        {id && !listed && cut && full ? <p className="trd-note">This span is past the first 10,000, so it isn’t in the list.</p> : null}
      </header>
      <div className="trd-body" key={id || shown.log}>
        {loose ? (
          <Part title="Log">
            <LogList tree={tree} logs={[loose]} open={loose.id} n={shown.n} reads={fullLogs} want={wantLog} />
          </Part>
        ) : full ? (
          <Details project={project} traceId={traceId} tree={tree} span={full} listed={listed} logs={own} openLog={shown.log} openN={shown.n} reads={fullLogs} wantLog={wantLog} onSelect={onSelect} />
        ) : details?.state === "missing" ? (
          <p className="trd-none" role="status">
            This span isn’t stored.
          </p>
        ) : details?.state === "failed" ? (
          <div className="trd-failed" role="alert">
            <FilterIcon name="triangleAlert" />
            <h3>Couldn’t load this span’s details</h3>
            <p>The rest of the trace is still shown.</p>
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={wantSpan}>
              Try again
            </button>
          </div>
        ) : details ? (
          <DetailsLoading />
        ) : null}
      </div>
    </section>
  );
}

function Fact({ name, error = false, children }: { name: string; error?: boolean; children: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd className={error ? "is-error" : undefined} title={children}>
        {children}
      </dd>
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="trd-part" aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function DetailsLoading() {
  return (
    <div aria-busy="true" aria-label="Loading span details" role="group">
      <Part title="Attributes">
        <div className="trd-bones" aria-hidden="true">
          {[130, 90, 110, 140, 90, 100, 170, 40, 80, 130].map((width, i) => (
            <span key={i} className="trp-bone" style={{ width }} />
          ))}
        </div>
      </Part>
      <Part title="Logs">
        <div className="trd-bones is-lines" aria-hidden="true">
          <span className="trp-bone" style={{ width: 300 }} />
          <span className="trp-bone" style={{ width: 240 }} />
        </div>
      </Part>
    </div>
  );
}

const sorted = (attributes: Record<string, string> | null): [string, string][] => Object.entries(attributes ?? {}).sort(([a], [b]) => a.localeCompare(b));

/** Everything stored for a span. A part without data is left out. */
function Details({
  project,
  traceId,
  tree,
  span,
  listed,
  logs,
  openLog,
  openN,
  reads,
  wantLog,
  onSelect,
}: {
  project: string;
  traceId: string;
  tree: TraceTree;
  span: TraceSpan;
  /** The span as the list has it; undefined when it is not there. */
  listed: LightSpan | undefined;
  logs: readonly LightLog[];
  openLog: string;
  openN: number;
  reads: Reads<LogDetail>;
  wantLog: (id: string) => void;
  onSelect: (spanId: string) => void;
}) {
  const exceptions = useMemo(() => spanExceptions(span, logs), [span, logs]);
  const lost = lostException(listed?.has_exception ?? false, exceptions);
  const above = exceptionAbove(tree, span.span_id);
  const attributes = sorted(span.attributes);
  const events = (span.events ?? []).filter((e) => !isExceptionEvent(e));
  const links = span.links ?? [];
  const mayBeBelow = hasFailedChild(tree, span.span_id);
  const nothing = exceptions.length === 0 && !lost && !above && !span.status_message && attributes.length === 0 && events.length === 0 && links.length === 0 && logs.length === 0;
  if (nothing) return <p className="trd-none">Nothing more is stored for this span.</p>;
  return (
    <>
      {exceptions.length > 0 || lost ? (
        <Part title={exceptions.length > 1 ? "Exceptions" : "Exception"}>
          {lost ? <p className="trd-hint">{lost}</p> : null}
          {exceptions.map((e, i) => (
            <ExceptionCard key={`${e.logId}-${e.time}-${i}`} exception={e} first={i === 0} mayBeBelow={mayBeBelow} reads={reads} want={wantLog} />
          ))}
        </Part>
      ) : above ? (
        <Part title="Exception">
          <p className="trd-hint">
            An exception is stored on {above.name}.{" "}
            <button type="button" className="trp-link" onClick={() => onSelect(above.id)}>
              Open that span
            </button>
          </p>
        </Part>
      ) : null}
      {span.status_message ? (
        <Part title="Status message">
          <p className="trd-text">{span.status_message}</p>
        </Part>
      ) : null}
      {attributes.length > 0 ? (
        <Part title="Attributes">
          <KvTable pairs={attributes} label="Span attributes" />
        </Part>
      ) : null}
      {events.length > 0 ? (
        <Part title="Events">
          <ul className="trd-list">
            {events.map((e, i) => (
              <li key={`${e.time}-${i}`}>
                <p className="trd-event">
                  <span className="trd-at">{fromStart(tree, e.time)}</span> {e.name}
                </p>
                {Object.keys(e.attributes ?? {}).length > 0 ? <KvTable pairs={sorted(e.attributes)} label={`Attributes of ${e.name}`} /> : null}
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
      {links.length > 0 ? (
        <Part title="Links">
          <ul className="trd-list">
            {links.map((l, i) => {
              const here = l.trace_id === traceId;
              const name = tree.spans.get(l.span_id)?.span.name;
              return (
                <li key={`${l.trace_id}-${l.span_id}-${i}`}>
                  {here ? (
                    <button type="button" className="trp-link" onClick={() => onSelect(l.span_id)}>
                      {name ?? `Span ${l.span_id}`}
                    </button>
                  ) : (
                    <Link className="trp-link" href={traceHref(project, l.trace_id, { span: l.span_id })}>
                      Span {l.span_id} of trace {l.trace_id}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </Part>
      ) : null}
      {logs.length > 0 ? (
        <Part title="Logs">
          <LogList tree={tree} logs={logs} open={openLog} n={openN} reads={reads} want={wantLog} />
        </Part>
      ) : null}
    </>
  );
}

/** One exception: what was raised, the app's own frames, and the full stack trace on request. */
function ExceptionCard({ exception: e, first, mayBeBelow, reads, want }: { exception: SpanException; first: boolean; mayBeBelow: boolean; reads: Reads<LogDetail>; want: (id: string) => void }) {
  const [open, setOpen] = useState(first);
  const [all, setAll] = useState(false);
  const stackId = useId();
  const card = useRef<HTMLElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (open && pressed.current) card.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (open && e.logId) want(e.logId);
  }, [open, e.logId, want]);
  const read = e.logId && open ? reads.of(e.logId) : null;
  const log = read?.state === "ok" ? read.data : null;
  const type = log?.attributes?.["exception.type"] ?? "";
  const title = exceptionTitle(type ? { type, message: log?.attributes?.["exception.message"] ?? "" } : log && e.onRequest ? { type: "", message: log.log.message } : e);
  const stack = log ? log.payload : e.stack;
  const parsed = useMemo(() => parseException(stack), [stack]);
  const frames = shownFrames(parsed);
  if (!open) {
    return (
      <button type="button" className="trd-exc is-closed" aria-expanded={false} onClick={() => {
        pressed.current = true;
        setOpen(true);
      }}>
        <span className="trd-exc__title">{title}</span>
      </button>
    );
  }
  return (
    <article className="trd-exc" aria-label={title} ref={card} tabIndex={-1}>
      <p className="trd-exc__title">{title}</p>
      {read && read.state !== "ok" ? <LogState state={read.state} loading="Loading the stack trace…" failed="Couldn’t load the stack trace." onRetry={() => want(e.logId)} /> : null}
      {frames.length > 0 ? (
        <ol className="trd-frames">
          {frames.map((f, i) => (
            <li key={i}>{frameLocation(f)}</li>
          ))}
        </ol>
      ) : null}
      {e.onRequest && mayBeBelow ? <p>Recorded on this request or job. It may have started in one of the failed spans below it.</p> : null}
      {stack ? (
        <p className="trd-exc__more">
          <button type="button" className="trp-link" aria-expanded={all} aria-controls={all ? stackId : undefined} onClick={() => setAll((v) => !v)}>
            {all ? "Hide stack trace" : "Show stack trace"}
          </button>
          <CopyAction className="trp-link" textOnly label="Copy" ariaLabel="Copy the stack trace" text={() => stack} />
        </p>
      ) : null}
      {all && stack ? (
        <pre id={stackId} className="trd-pre" tabIndex={0} aria-label="Stack trace">
          {stack}
        </pre>
      ) : null}
    </article>
  );
}

/** The line in the place of a log that is loading, failed or gone. */
function LogState({ state, loading, failed, onRetry }: { state: "loading" | "missing" | "failed"; loading: string; failed: string; onRetry: () => void }) {
  if (state === "loading") return <p role="status">{loading}</p>;
  if (state === "missing") return <p role="status">This log is no longer stored.</p>;
  return (
    <p role="alert">
      {failed}{" "}
      <button type="button" className="trp-link" onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

/** Log lines that open in place. `open` starts open, and comes into view; a new `n` does it again. */
function LogList({ tree, logs, open, n, reads, want }: { tree: TraceTree; logs: readonly LightLog[]; open: string; n: number; reads: Reads<LogDetail>; want: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set(open ? [open] : []));
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!open) return;
    setOpened((o) => new Set(o).add(open));
    want(open);
  }, [open, n, want]);
  // "Show all" goes away: the first log it brought takes the focus.
  const pressed = useRef(false);
  useEffect(() => {
    if (all && pressed.current) list.current?.querySelectorAll<HTMLElement>(".trd-log")[SHORT_LIST]?.focus({ preventScroll: true });
  }, [all]);
  const past = logs.findIndex((l) => l.id === open) >= SHORT_LIST;
  const short = !all && !past;
  // A log past the short list was opened: the list stays long, so that it stays in it.
  useEffect(() => {
    if (past) setAll(true);
  }, [past]);
  useEffect(() => {
    if (open) list.current?.querySelector(`[data-log="${CSS.escape(open)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, n]);
  return (
    <>
      <ul className="trd-logs" ref={list}>
        {(short ? logs.slice(0, SHORT_LIST) : logs).map((l, i) => {
          const isOpen = opened.has(l.id);
          return (
            <li key={`${l.id}-${i}`} data-log={l.id}>
              <button
                type="button"
                className={`trd-log is-${levelTone(l.level)}`}
                aria-expanded={isOpen}
                onClick={() => {
                  if (!isOpen) want(l.id);
                  setOpened((o) => {
                    const next = new Set(o);
                    if (!next.delete(l.id)) next.add(l.id);
                    return next;
                  });
                }}
              >
                <span className="trd-at">{fromStart(tree, l.timestamp)}</span>
                <span className="trd-level">{l.level}</span>
                <span className="trd-message">{l.message}</span>
              </button>
              {isOpen ? <FullLog read={reads.of(l.id)} onRetry={() => want(l.id)} /> : null}
            </li>
          );
        })}
      </ul>
      {short && logs.length > SHORT_LIST ? (
        <button type="button" className="trp-link" onClick={() => {
          pressed.current = true;
          setAll(true);
        }}>
          Show all {logs.length.toLocaleString("en-US")} logs
        </button>
      ) : null}
    </>
  );
}

/** One log in full, all of it as text. */
function FullLog({ read, onRetry }: { read: Read<LogDetail>; onRetry: () => void }) {
  const tz = useTimeZone();
  if (read.state !== "ok") {
    return (
      <div className="trd-full">
        <LogState state={read.state} loading="Loading the log…" failed="Couldn’t load this log." onRetry={onRetry} />
      </div>
    );
  }
  const { log, attributes, payload, code } = read.data;
  const at = code ? [code.line > 0 ? `${code.file}:${code.line}` : code.file, code.function].filter(Boolean).join(" in ") : "";
  const facts: [string, string][] = [["Time", formatExact(log.timestamp, tz)], ["Logger", log.logger_name], ["Code", at]].filter((f): f is [string, string] => f[1] !== "");
  const pairs = sorted(attributes);
  return (
    <div className="trd-full">
      <p className="trd-text">{log.message}</p>
      <dl>
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {pairs.length > 0 ? <KvTable pairs={pairs} label="Log attributes" /> : null}
      {payload ? (
        <pre className="trd-pre" tabIndex={0} aria-label="Payload">
          {payload}
        </pre>
      ) : null}
    </div>
  );
}
