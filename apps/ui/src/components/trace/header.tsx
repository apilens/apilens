"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { TraceSummary } from "@/lib/identity";
import { projectHref, traceHref } from "@/lib/routes";
import { useTimeZone } from "@/lib/time-zone-context";
import { FACT_LABELS, type TraceLinkState, requestHref, traceBadge, traceFacts, traceTitle } from "@/lib/trace";
import { CopyAction } from "../copy-action";
import { type DrawerFact, DrawerFacts } from "../explore/drawer-facts";
import { Tip } from "../explore/tip";
import { RailIcon } from "../shell/rail-icons";
import { TraceChips } from "./trace-chips";

/**
 * The trace's title and facts (Figma 641:597): the way back to the list, what the trace is called
 * and how it ended, then its numbers. `facts` is what stands in the numbers' place: grey blocks
 * while they load, an error with its own retry, or nothing when the page has a box instead.
 */
export function TraceHeader({
  project,
  traceId,
  link,
  summary,
  facts,
  openRequest,
  onRetry,
  actions,
}: {
  project: string;
  traceId: string;
  /** The page's own link, for Copy link. */
  link: TraceLinkState;
  /** Null until it is known. */
  summary: TraceSummary | null;
  facts: "shown" | "loading" | "failed" | "none";
  /** Whether the header has the button to the request; a box may have it instead. */
  openRequest: boolean;
  onRetry: () => void;
  /** In the Traces list's drawer: its own actions after Copy link, and no breadcrumb (the list is beside it). The facts are then TraceFactsColumn's. */
  actions?: ReactNode;
}) {
  const tz = useTimeZone();
  const badge = summary && traceBadge(summary);
  const request = summary?.requests[0];
  const title = traceTitle(traceId, summary);
  return (
    <header className="trp-head">
      <div className="trp-head__row">
        {actions ? (
          <h2 className="trp-title" title={title}>
            {title}
          </h2>
        ) : (
          <>
            <nav className="trp-crumb" aria-label="Breadcrumb">
              <Link href={projectHref(project, "traces")}>Traces</Link>
              <span aria-hidden="true">/</span>
            </nav>
            <h1 className="trp-title" title={title}>
              {title}
            </h1>
          </>
        )}
        {badge ? <span className={`ah-badge ah-badge--mono ah-badge--${badge.tone}`}>{badge.text}</span> : null}
        <div className="trp-head__end">
          {openRequest && request ? (
            <Tip label="Open request in Explore">
              <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon" href={requestHref(project, request)} aria-label="Open request in Explore">
                <RailIcon name="api" className="cp-ic" />
              </Link>
            </Tip>
          ) : null}
          <CopyAction className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon" icon="link" iconOnly label="Copy link" ariaLabel="Copy link to this trace" text={() => `${window.location.origin}${traceHref(project, traceId, link)}`} />
          {actions}
        </div>
      </div>
      {summary && facts === "shown" ? <TraceChips summary={summary} /> : null}
      {facts === "none" || actions ? null : facts === "failed" ? (
        <p className="trp-head__error" role="alert">
          Couldn’t load the summary.{" "}
          <button type="button" className="trp-link" onClick={onRetry}>
            Try again
          </button>
        </p>
      ) : (
        <dl className="trp-facts" aria-label="Trace facts" aria-busy={facts === "loading" || undefined}>
          {summary && facts === "shown"
            ? traceFacts(summary, tz).map((f) => (
                <div key={f.label}>
                  <dt>{f.label}</dt>
                  <dd className={f.tone === "error" ? "is-error" : undefined} title={f.title}>
                    <span>{f.value}</span>
                    {f.label === "Trace ID" ? <CopyAction iconOnly className="trp-copy" ariaLabel="Copy the trace ID" text={() => traceId} /> : null}
                  </dd>
                </div>
              ))
            : FACT_LABELS.map((label) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <span className="trp-bone" aria-hidden="true" />
                  </dd>
                </div>
              ))}
        </dl>
      )}
    </header>
  );
}

/** The facts that read in mono in the drawer's column, as Explore's (numbers, times, ids). */
const MONO_FACTS: ReadonlySet<string> = new Set(["Duration", "Spans", "Failed spans", "Logs", "Issues", "Database", "HTTP", "Started", "Trace ID"]);

/** The trace's facts as the drawer's facts column lists them: Explore's, with Trace ID wrapping and its copy button. */
export function drawerFacts(summary: TraceSummary, tz: string, copy: ReactNode): DrawerFact[] {
  return traceFacts(summary, tz).map((f) => ({
    label: f.label,
    // The whole id, wrapping; the services one per line, so none is cut.
    value:
      f.label === "Trace ID"
        ? (f.title ?? f.value)
        : f.label === "Services" && summary.services?.length
          ? summary.services.map((name) => (
              <span key={name} className="trd-service">
                {name}
              </span>
            ))
          : f.value,
    title: f.title,
    mono: MONO_FACTS.has(f.label),
    wrap: f.label === "Trace ID",
    tone: f.tone,
    after: f.label === "Trace ID" ? copy : undefined,
  }));
}

/**
 * The trace's facts in the Traces list's drawer: the left section, Explore's request facts column
 * (DrawerFacts), beside the waterfall. Grey blocks while they load; an error with its own retry.
 */
export function TraceFactsColumn({ traceId, summary, facts, onRetry }: { traceId: string; summary: TraceSummary | null; facts: "shown" | "loading" | "failed" | "none"; onRetry: () => void }) {
  const tz = useTimeZone();
  if (facts === "none") return null;
  return (
    <aside className="exd-side trd-side" aria-label="Trace facts">
      {facts === "failed" ? (
        <p className="trd-side__error" role="alert">
          Couldn’t load the summary.{" "}
          <button type="button" className="trp-link" onClick={onRetry}>
            Try again
          </button>
        </p>
      ) : summary && facts === "shown" ? (
        <DrawerFacts label="Trace facts" facts={drawerFacts(summary, tz, <CopyAction iconOnly className="trp-copy" ariaLabel="Copy the trace ID" text={() => traceId} />)} />
      ) : (
        <DrawerFacts busy label="Trace facts" facts={FACT_LABELS.map((label) => ({ label, value: <span className="trp-bone" aria-hidden="true" /> }))} />
      )}
    </aside>
  );
}
