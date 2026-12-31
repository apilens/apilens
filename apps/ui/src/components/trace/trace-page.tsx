"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { paramsRecord } from "@/lib/explore-query";
import type { LightTrace, TraceSummary } from "@/lib/identity";
import { projectHref, traceHref } from "@/lib/routes";
import { type TraceAsk, type TraceLinkState, askTrace, needsWholeTrace, onlyRequest, onlyRequestText, parseTraceLink, requestHref, traceApi } from "@/lib/trace";
import type { LightTraceAnswer, TraceSummaryAnswer } from "@/lib/trace-read";
import { buildTree } from "@/lib/trace-tree";
import { withBrowserRoot } from "@/lib/trace-vitals";
import { FilterIcon } from "../explore/filter-icons";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { TraceFactsColumn, TraceHeader } from "./header";
import { FindingsNotice, MissingNotice } from "./notices";
import { Waterfall, WaterfallLoading } from "./waterfall";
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

/**
 * The trace in the Traces list's drawer instead of on its own page: no breadcrumb, the drawer's own
 * actions in the header, and links that keep the list.
 */
export interface TraceInDrawer {
  /** Shows the trace at `link` (another span, or the whole trace), in place: Back closes the drawer. */
  go: (link: TraceLinkState) => void;
  /** Open full page and Close, at the end of the header. */
  actions: ReactNode;
  onClose: () => void;
}

/** The server's answers this tab has had. Back mounts the page anew with the answer it first had. */
const shownBefore = new Set<string>();

/**
 * One trace: its header, what is missing or was found, and its waterfall. The summary and the spans
 * are read on their own, so one that is slow or fails leaves the other on screen. The span shown is
 * in the URL, changed with `pushState`, so Back returns to the last one.
 */
export function TracePage({
  project,
  traceId,
  first,
  drawer,
}: {
  project: string;
  traceId: string;
  first: TraceFirst;
  drawer?: TraceInDrawer;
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
  // A browser trace's root is the page's fetch call, which the browser recorded: it leads the tree, and
  // its absence among the server's spans is no missing part.
  const rooted = useMemo(() => (trace ? withBrowserRoot(trace, facts?.browser) : null), [trace, facts?.browser]);
  const tree = useMemo(() => rooted && buildTree(rooted.trace), [rooted]);

  /** Shows a span, or "" for none, such as for a log that stands under no span. */
  const select = useCallback((span: string, how: "push" | "replace" = "push") => {
    // The address itself: `link` follows it a moment later, and keys can come faster.
    if (span === parseTraceLink(paramsRecord(new URLSearchParams(window.location.search))).span) return;
    if (drawer) drawer.go({ start: link.start, span });
    else if (how === "replace") window.history.replaceState(null, "", traceHref(project, traceId, { start: link.start, span }));
    else window.history.pushState(null, "", traceHref(project, traceId, { start: link.start, span }));
  }, [project, traceId, link, drawer]);

  const loadWhole = () => {
    if (drawer) drawer.go({ start: "", span: link.span });
    else window.history.replaceState(null, "", traceHref(project, traceId, { span: link.span }));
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

  const factsState = box === "not-stored" || box === "failed" ? "none" : facts ? "shown" : summary.state === "failed" ? "failed" : "loading";
  // In the drawer, the box or the waterfall sits beside the facts column, as Explore's request drawer.
  const body = (
    <>
      {box === "not-stored" ? (
        <StateBox
          icon={<Icon name="explore" />}
          title="This trace isn’t stored"
          text="It may be older than your project keeps traces, or the link may be wrong."
          action={
            drawer ? (
              <button type="button" className="ah-btn ah-btn--secondary" onClick={drawer.onClose}>
                Close
              </button>
            ) : (
              <Link className="ah-btn ah-btn--secondary" href={projectHref(project, "traces")}>
                Back to traces
              </Link>
            )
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
        <Failure title="Couldn’t load the spans" text="The trace’s summary is still correct. Try again in a moment." onRetry={() => readLight(start)} />
      ) : trace && tree ? (
        <>
          <MissingNotice summary={facts && rooted?.rooted ? { ...facts, has_root: true } : facts} trace={rooted?.trace ?? trace} start={start} onLoadWhole={loadWhole} />
          {facts ? <FindingsNotice findings={facts.performance_issues} tree={tree} /> : null}
          {/* One view: logs sit in the tree under their span and in that span's details. */}
          <div className="trp-main">
            <Waterfall tree={tree} findings={facts?.performance_issues ?? null} selected={link.span} onSelect={select} details={{ project, traceId, start }} browser={facts?.browser ?? null} />
          </div>
        </>
      ) : (
        <div className="trp-main">
          <WaterfallLoading />
        </div>
      )}
    </>
  );

  return (
    <div className={drawer ? "trp trp--drawer" : "trp"}>
      <TraceHeader
        project={project}
        traceId={traceId}
        link={link}
        summary={facts}
        facts={factsState}
        openRequest={box !== "only-request"}
        onRetry={() => readSummary(start)}
        actions={drawer?.actions}
      />
      {drawer ? (
        <div className="exd-split trd-split">
          <TraceFactsColumn traceId={traceId} summary={facts} facts={factsState} onRetry={() => readSummary(start)} />
          <div className="trd-main">{body}</div>
        </div>
      ) : (
        body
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
