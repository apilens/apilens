"use client";

import type { ReactNode } from "react";
import { type TracesQuery, tracesHref } from "@/lib/traces";
import { Icon } from "../icons";
import { ScopePick } from "../traffic/scope-select";
import { DurationChart } from "./duration-chart";
import { TraceFilters } from "./filters";
import { SpanTable } from "./span-table";
import { TraceTable } from "./trace-table";
import "../explore/explore.css";
import "../explore/explore-filter.css";
import "./traces.css";

/** The title row: the page's name, what its traces are, and the page's controls. */
export function TracesHead({ children }: { children: ReactNode }) {
  return (
    <header className="trx-head">
      <h1>Traces</h1>
      <p>Stored traces only. Failed and slow requests are normally kept; the rest are a sample.</p>
      <div className="trx-head__end">{children}</div>
    </header>
  );
}

const nothing = () => {};

/**
 * The page before its first answers (Figma 647:1914): what the URL already says is real, but
 * inert, and bars and rows stand in for the data. A search has no chart.
 */
export function TracesLoading({ project, query: q }: { project: string; query: TracesQuery }) {
  const href = () => tracesHref(project, q);
  return (
    <div className="trx" aria-busy="true">
      <div className="trx-inert" inert>
        <TracesHead>
          <ScopePick field="app" picked={q.app} values={[]} label={() => "App"} href={href} unread="" />
          <ScopePick field="env" picked={q.env} values={[]} label={(v) => v} href={href} unread="" />
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm">
            <Icon name="refresh" />
            Refresh
          </button>
        </TracesHead>
        <div className="trx-tools">
          <TraceFilters project={project} query={q} onChange={nothing} />
          <div className="ah-search trx-search">
            <Icon name="explore" />
            <span className={q.q ? undefined : "is-prompt"}>{q.q || "Find spans by name"}</span>
          </div>
        </div>
        {q.q ? null : <DurationChart query={q} histogram={null} matching={null} onChange={nothing} onRetry={nothing} />}
        {q.q ? <SpanTable project={project} rows={null} /> : <TraceTable project={project} rows={null} sort={q.sort} onSort={nothing} />}
      </div>
      <footer className="trx-foot" role="status">
        {q.q ? "Searching spans…" : "Loading traces…"}
      </footer>
    </div>
  );
}
