"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { paramsRecord } from "@/lib/explore-query";
import type { LightLog, LightTrace, LogDetail, TraceSpan, TraceSummary } from "@/lib/identity";
import { projectHref, traceHref } from "@/lib/routes";
import { type TraceAsk, askTrace, needsWholeTrace, onlyRequest, onlyRequestText, parseTraceLink, requestHref, traceApi } from "@/lib/trace";
import type { LightTraceAnswer, TraceLogAnswer, TraceSpanAnswer, TraceSummaryAnswer } from "@/lib/trace-read";
import { buildTree, logKey, spanKey } from "@/lib/trace-tree";
import { FilterIcon } from "../explore/filter-icons";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { TraceHeader } from "./header";
import { FindingsNotice, MissingNotice } from "./notices";
import { type Shown, SpanDrawer, useReads } from "./span-drawer";
import { type Found, NOTHING_FOUND, TraceSearch } from "./trace-search";
import { type FocusRequest, Waterfall, WaterfallLoading } from "./waterfall";
import "./trace.css";

/** One read of the page. "missing" is an answer: nothing is stored. */
type Part<T> = { state: "loading" | "missing" | "failed" } | { state: "ok"; data: T };
const LOADING = { state: "loading" } as const;
const part = <T,>(a: Exclude<TraceAsk<T>, undefined>): Part<T> => (a === null ? { state: "failed" } : a === "missing" ? { state: "missing" } : { state: "ok", data: a });

interface Light {
  trace: LightTrace;
  /** The start time it was read around, "" for every stored day. */
  start: string;
  /** Reading it again without the start time failed, so this answer stays. */
  settled: boolean;
}

/** What the server began to read for a visit. */
export interface TraceFirst {
  /** This answer; the router can show one again long after it was read. */
  id: string;
  /** The start time of the link the page was opened with. */
  start: string;
  /** Undefined when the session could not read it, so the browser does. */
  summary: Promise<TraceAsk<TraceSummary>>;
}

/** The server's answers this tab has had. Back mounts the page anew with the answer it first had. */
const shownBefore = new Set<string>();

const NO_LOG = { id: "", loose: false, n: 0 };

/**
 * One trace: its header, what is missing or was found, its waterfall and the details of one span.
 * Each is read on its own, so one that is slow or fails leaves the others on screen. The span shown
 * is in the URL, changed with `pushState`, so Back returns to the last one.
 */
export function TracePage({
  project,
  traceId,
  first,
}: {
  project: string;
  traceId: string;
  first: TraceFirst;
}) {
  const params = useSearchParams();
  const link = useMemo(() => parseTraceLink(paramsRecord(new URLSearchParams(params))), [params]);
  /** What the reads look around. "Load the whole trace" lets go of it, also for older entries of the history. */
  const [start, setStart] = useState(link.start);
  const [summary, setSummary] = useState<Part<TraceSummary>>(LOADING);
  const [light, setLight] = useState<Part<Light>>(LOADING);
  const running = useRef(new Map<string, AbortController>());
  /** The server's last new answer, and the start time in the URL when the page was mounted. */
  const taken = useRef("");
  const mountedAt = useRef(link.start);

  /** Asks a handler, cancelling an earlier read of the same `slot`. */
  const ask = useCallback(<A extends { ok: true }>(slot: string, handler: string, from: string) => {
    running.current.get(slot)?.abort();
    const stop = new AbortController();
    running.current.set(slot, stop);
    return askTrace<A>(traceApi(project, traceId, handler, { start: from }), stop.signal);
  }, [project, traceId]);

  const readSummary = useCallback(async (from: string) => {
    setSummary(LOADING);
    const a = await ask<TraceSummaryAnswer>("summary", "summary", from);
    if (a !== undefined) setSummary(part(a && a !== "missing" ? a.summary : a));
  }, [ask]);

  /** Whether these spans are on screen: a new read of the summary alone does not take them away. */
  const drawn = useRef(false);
  const readLight = useCallback(async (from: string) => {
    drawn.current = false;
    setLight(LOADING);
    const a = await ask<LightTraceAnswer>("spans", "spans", from);
    if (a !== undefined) setLight(part(a && a !== "missing" ? { trace: a.trace, start: from, settled: false } : a));
  }, [ask]);

  useEffect(() => {
    let live = true;
    const reads = running.current;
    if (taken.current !== first.id && shownBefore.has(first.id)) {
      // An old answer: both parts are read now, so that they fit together.
      readSummary(mountedAt.current);
      readLight(mountedAt.current);
    } else {
      shownBefore.add(first.id);
      taken.current = first.id;
      setStart(first.start);
      setSummary(LOADING);
      first.summary.then(
        (a) => {
          if (!live) return;
          if (a === undefined) readSummary(first.start);
          else setSummary(part(a));
        },
        () => live && setSummary({ state: "failed" }),
      );
      readLight(first.start);
    }
    return () => {
      live = false;
      for (const stop of reads.values()) stop.abort();
      reads.clear();
    };
  }, [first, readSummary, readLight]);

  // Spans read around a start time may not be all of them. Only the summary can tell, so they wait
  // for it, and are read once more without that time when it counts more.
  const facts = summary.state === "ok" ? summary.data : null;
  const open = light.state === "ok" && light.data.trace.range_limited && !light.data.settled;
  const partial = open && needsWholeTrace(facts, light.data.trace);
  useEffect(() => {
    if (!partial) return;
    ask<LightTraceAnswer>("spans", "spans", "").then((a) => {
      if (a === undefined) return;
      if (a && a !== "missing") setLight({ state: "ok", data: { trace: a.trace, start: "", settled: true } });
      else setLight((p) => (p.state === "ok" ? { state: "ok", data: { ...p.data, settled: true } } : p));
    });
  }, [partial, ask]);
  const waiting = partial || (open && summary.state === "loading" && !drawn.current);
  const shown = light.state === "ok" && !waiting ? light.data : null;
  useEffect(() => {
    if (shown) drawn.current = true;
  }, [shown]);
  const trace = shown?.trace ?? null;
  const tree = useMemo(() => trace && buildTree(trace), [trace]);

  // The details: the span of the URL, and the log opened from the tree. A log without a loaded span
  // has details of its own, which the URL does not name.
  const [log, setLog] = useState(NO_LOG);
  /** The span just chosen, until the URL has it: the router brings a new URL to the page a render later. */
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    if (chosen === link.span) setChosen(null);
  }, [chosen, link.span]);
  const span = chosen ?? link.span;
  const [found, setFound] = useState<Found>(NOTHING_FOUND);
  const [focusRequest, setFocusRequest] = useState<FocusRequest>({ n: 0, key: "", closing: false });
  const spans = useReads<TraceSpan>();
  const fullLogs = useReads<LogDetail>();
  const askSpan = useCallback(async (spanId: string, from: string, signal: AbortSignal): Promise<TraceAsk<TraceSpan>> => {
    const a = await askTrace<TraceSpanAnswer>(traceApi(project, traceId, `spans/${spanId}`, { start: from }), signal);
    return a && a !== "missing" ? a.span : a;
  }, [project, traceId]);
  const askLog = useCallback(async (logId: string, signal: AbortSignal): Promise<TraceAsk<LogDetail>> => {
    const a = await askTrace<TraceLogAnswer>(traceApi(project, traceId, `logs/${encodeURIComponent(logId)}`), signal);
    return a && a !== "missing" ? a.log : a;
  }, [project, traceId]);

  const go = useCallback((span: string) => {
    setChosen(span);
    if (span !== parseTraceLink(paramsRecord(new URLSearchParams(window.location.search))).span) window.history.pushState(null, "", traceHref(project, traceId, { start: link.start, span }));
  }, [project, traceId, link]);
  const select = useCallback((span: string) => {
    setLog(NO_LOG);
    go(span);
  }, [go]);
  const selectLog = useCallback((l: LightLog) => {
    const loose = !tree?.spans.has(l.span_id);
    setLog((p) => ({ id: l.id, loose, n: p.n + 1 }));
    if (!loose) go(l.span_id);
  }, [tree, go]);
  /** Selects from within the details, whose button goes away: the focus goes to the row. */
  const follow = useCallback((span: string) => {
    select(span);
    setFocusRequest((r) => ({ n: r.n + 1, key: tree?.spans.has(span) ? spanKey(span) : "", closing: false }));
  }, [select, tree]);
  /** Closes the details. From within them the focus goes to the row of `key`, else it stays in the tree. */
  const close = useCallback((key: string) => {
    select("");
    setFocusRequest((r) => ({ n: r.n + 1, key, closing: true }));
  }, [select]);
  // Back and forward show the span of that entry, not a log opened since.
  useEffect(() => {
    const onPop = () => {
      setLog(NO_LOG);
      setChosen(null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const details: Shown | null = log.loose ? { span: "", log: log.id, n: log.n } : span ? { span, log: log.id, n: log.n } : null;
  const opened = details && (details.span ? (tree?.spans.get(details.span)?.span.name ?? "the linked span") : "a log");

  const loadWhole = () => {
    window.history.replaceState(null, "", traceHref(project, traceId, { span }));
    setStart("");
    readSummary("");
    readLight("");
  };

  const noLight = light.state === "failed" || light.state === "missing";
  const request = facts?.requests[0];
  const box =
    summary.state === "missing" ? "not-stored"
    : summary.state === "failed" && noLight ? "failed"
    : facts && request && (onlyRequest(facts) || (facts.spans + facts.logs === 0 && light.state === "missing")) ? "only-request"
    : facts && noLight ? "no-light"
    : null;

  return (
    <div className="trp">
      <TraceHeader
        project={project}
        traceId={traceId}
        link={link}
        summary={facts}
        facts={box === "not-stored" || box === "failed" ? "none" : facts ? "shown" : summary.state === "failed" ? "failed" : "loading"}
        openRequest={box !== "only-request"}
        onRetry={() => readSummary(start)}
      />
      {box === "not-stored" ? (
        <StateBox
          icon={<Icon name="explore" />}
          title="This trace isn’t stored"
          text="It may be older than your project keeps traces, or the link may be wrong."
          action={
            <Link className="ah-btn ah-btn--secondary" href={projectHref(project, "traces")}>
              Back to traces
            </Link>
          }
        />
      ) : box === "failed" ? (
        <Failure
          title="Couldn’t load this trace"
          text="Something went wrong on our side. Try again in a moment."
          onRetry={() => {
            readSummary(start);
            readLight(start);
          }}
        />
      ) : box === "only-request" && facts && request ? (
        <StateBox
          icon={<Icon name="explore" />}
          title="Only the request was kept"
          text={onlyRequestText(facts)}
          action={
            <Link className="ah-btn ah-btn--secondary" href={requestHref(project, request)}>
              Open request in Explore
            </Link>
          }
        />
      ) : box === "no-light" ? (
        <Failure title="Couldn’t load the spans" text="The summary above is still correct. Try again in a moment." onRetry={() => readLight(start)} />
      ) : trace && tree ? (
        <>
          <MissingNotice summary={facts} trace={trace} start={start} onLoadWhole={loadWhole} />
          {facts ? <FindingsNotice findings={facts.performance_issues} tree={tree} /> : null}
          <div className={`trp-split${details ? " has-details" : ""}`}>
            <div className="trp-main">
              <Waterfall
                tree={tree}
                findings={facts?.performance_issues ?? null}
                selected={log.loose ? "" : span}
                selectedLog={log.loose ? log.id : ""}
                byLog={log.id !== "" && !log.loose}
                found={found}
                search={<TraceSearch project={project} traceId={traceId} start={shown?.start ?? ""} tree={tree} onFound={setFound} />}
                details={details !== null}
                focusRequest={focusRequest}
                onSelect={select}
                onSelectLog={selectLog}
                onClose={() => close("")}
              />
            </div>
            {details ? (
              <SpanDrawer
                project={project}
                traceId={traceId}
                start={start}
                tree={tree}
                logs={trace.logs}
                cut={trace.spans_truncated}
                requests={facts?.requests ?? []}
                shown={details}
                spans={spans}
                fullLogs={fullLogs}
                askSpan={askSpan}
                askLog={askLog}
                onSelect={follow}
                onClose={() => close(details.span ? (tree.spans.has(details.span) ? spanKey(details.span) : "") : logKey(details.log))}
              />
            ) : null}
            <p className="ps-sr" role="status">
              {opened ? `Details of ${opened} are open.` : ""}
            </p>
          </div>
        </>
      ) : (
        <div className="trp-main">
          <WaterfallLoading />
        </div>
      )}
    </div>
  );
}

function Failure({ title, text, onRetry }: { title: string; text: string; onRetry: () => void }) {
  return (
    <StateBox
      tone="error"
      icon={<FilterIcon name="triangleAlert" />}
      title={title}
      text={text}
      action={
        <button type="button" className="ah-btn ah-btn--secondary" onClick={onRetry}>
          Try again
        </button>
      }
    />
  );
}
