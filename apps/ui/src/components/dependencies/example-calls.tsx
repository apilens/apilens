"use client";

import Link from "next/link";
import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, useEffect, useId, useRef } from "react";
import {
  type CallSort,
  DRAWER_TABS,
  type DependenciesQuery,
  type DependencyId,
  type DependencyTab,
  type ExampleCall,
  callDuration,
  callHref,
  calledBy,
  count,
  dependencyKey,
  dependencyTitle,
  isGrouped,
  mixesOperations,
  timeSpent,
} from "@/lib/dependencies";
import type { DependencyRow, NamedApp } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { DrawerSheet } from "../explore/drawer-sheet";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { AppsTab, EndpointsTab, OverviewTab } from "./drawer-tabs";

/** Rows drawn while the calls are read. */
const BONES = 6;
const SORTS: readonly { sort: CallSort; label: string }[] = [
  { sort: "slowest", label: "Slowest" },
  { sort: "latest", label: "Latest" },
];
/** A menu or dialog that is open, other than the drawer. It takes Escape first. */
const OPEN_MENU = '[role="dialog"]:not(.dpx-drawer), [role="menu"], dialog[open]';

/** ←/→, Home and End between the tabs, as in Explore's request drawer. */
function moveTab(key: string, current: DependencyTab): DependencyTab | null {
  const tabs = DRAWER_TABS.map((t) => t.tab);
  const i = tabs.indexOf(current);
  if (key === "ArrowRight") return tabs[(i + 1) % tabs.length];
  if (key === "ArrowLeft") return tabs[(i - 1 + tabs.length) % tabs.length];
  if (key === "Home") return tabs[0];
  if (key === "End") return tabs[tabs.length - 1];
  return null;
}

/**
 * One dependency in Explore's drawer (Figma 645:2158): its numbers from the table's row, then the
 * tabs Overview (calls over time, percentiles, status codes), Endpoints, Apps and Example calls,
 * each a link to its trace with its span selected. Another row, or j / k, changes what it shows.
 * ×, Escape and a click elsewhere on the page close it.
 */
export function ExampleCalls({
  project,
  query,
  apps,
  href,
  onGo,
  onTab,
  canPrev,
  canNext,
  onMove,
  dependency: d,
  rows,
  calls,
  failed,
  sort,
  onlyFailed,
  focusOn,
  onSort,
  onOnlyFailed,
  onRetry,
  onClose,
  onDismiss,
}: {
  project: string;
  /** The page's state, whose time and scope the tabs read. */
  query: DependenciesQuery;
  /** The project's apps, for the Apps tab's names. */
  apps: readonly NamedApp[];
  href: (next: DependenciesQuery) => string;
  /** Endpoints' and apps' links: the page in that state. */
  onGo: (next: DependenciesQuery) => void;
  onTab: (tab: DependencyTab) => void;
  canPrev: boolean;
  canNext: boolean;
  /** Previous (-1) or next (1) dependency of the table. */
  onMove: (by: -1 | 1) => void;
  dependency: DependencyId;
  /** The table's rows; null while it has none. */
  rows: readonly DependencyRow[] | null;
  /** Null while they are read, or when that failed. */
  calls: readonly ExampleCall[] | null;
  failed: boolean;
  sort: CallSort;
  onlyFailed: boolean;
  /** The dependency a person just opened, by its key: the title then takes the focus. */
  focusOn: RefObject<string | null>;
  onSort: (sort: CallSort) => void;
  onOnlyFailed: (on: boolean) => void;
  onRetry: () => void;
  /** × and Escape. */
  onClose: () => void;
  /** A click outside the drawer, which has its own use for the focus. */
  onDismiss: () => void;
}) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const key = dependencyKey(d);
  const row = rows?.find((r) => dependencyKey(r) === key);

  useEffect(() => {
    if (focusOn.current === key) title.current?.focus();
    focusOn.current = null;
  }, [key, focusOn]);

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // Before any other listener, while a menu that this key closes is still there to be seen.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !document.querySelector(OPEN_MENU)) close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const facts: { label: string; value: string | undefined; bad?: boolean }[] = [
    { label: "Calls", value: row && count(row.calls) },
    { label: "Failed", value: row && count(row.errors), bad: row !== undefined && row.errors > 0 },
    { label: "Average", value: row && callDuration(row.avg_ms) },
    { label: "Slowest", value: row && callDuration(row.max_ms) },
    { label: "Total time", value: row && timeSpent(row.total_ms) },
  ];

  const tab = query.tab;
  const onTabKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = moveTab(e.key, tab);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onTab(next);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };

  const callsPanel = (
    <section aria-labelledby={`${id}-calls`}>
      <div className="dpx-calls__head">
        <h3 id={`${id}-calls`}>Example calls</h3>
        <div className="dpx-calls__sort" role="group" aria-label="Order">
          {SORTS.map((s) => (
            <button key={s.sort} type="button" className="dpx-chip" aria-pressed={sort === s.sort} onClick={() => onSort(s.sort)}>
              {s.label}
            </button>
          ))}
        </div>
        <button type="button" className="dpx-chip" aria-pressed={onlyFailed} onClick={() => onOnlyFailed(!onlyFailed)}>
          Failed only
        </button>
      </div>
      <p className="dpx-note">From stored traces, so this is a sample. Select a call to open its trace.</p>
      {mixesOperations(d, rows ?? []) ? <p className="dpx-note">This dependency has no operation name, so other operations may be listed.</p> : null}
      <CallList project={project} calls={calls} failed={failed} onlyFailed={onlyFailed} onRetry={onRetry} />
    </section>
  );

  return (
    <DrawerSheet label={dependencyTitle(d)} rows=".trx-table tbody tr" className="dpx-drawer" onClose={onDismiss}>
      <div className="exd">
        <header className="exd-head">
          <h2 ref={title} tabIndex={-1} title={dependencyTitle(d)}>
            {dependencyTitle(d)}
          </h2>
          <Tip label="Close" keys={["Esc"]}>
            <button type="button" className="ah-x" aria-label="Close" aria-keyshortcuts="Escape" onClick={onClose}>
              <Icon name="x" />
            </button>
          </Tip>
        </header>
        <dl className="dpx-facts">
          {facts.map((f) => (
            <div key={f.label}>
              <dt>{f.label}</dt>
              <dd className={f.bad ? "is-failed" : undefined}>{f.value ?? "–"}</dd>
            </div>
          ))}
        </dl>
        {isGrouped(d) ? (
          <div className="dpx-drawer__body">
            <p className="dpx-note">These are many small dependencies counted together, so there is nothing more to show for them one by one.</p>
          </div>
        ) : (
          <>
            <div className="exd-menu dpx-tabs" role="tablist" aria-label="Dependency details" aria-orientation="horizontal" onKeyDown={onTabKey}>
              {DRAWER_TABS.map((t) => (
                <button
                  key={t.tab}
                  type="button"
                  role="tab"
                  id={`${id}-${t.tab}-tab`}
                  aria-controls={`${id}-panel`}
                  aria-selected={tab === t.tab}
                  tabIndex={tab === t.tab ? 0 : -1}
                  onClick={() => onTab(t.tab)}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div className="dpx-drawer__body" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}-tab`} tabIndex={0}>
              {tab === "overview" ? (
                <OverviewTab project={project} query={query} />
              ) : tab === "endpoints" ? (
                <EndpointsTab project={project} query={query} href={href} onGo={onGo} />
              ) : tab === "apps" ? (
                <AppsTab project={project} query={query} href={href} onGo={onGo} apps={apps} />
              ) : (
                callsPanel
              )}
            </div>
          </>
        )}
        <footer className="exd-foot">
          <span className="exd-keys">j k to move · Esc to close</span>
          <Tip label="Previous dependency" keys={["K"]}>
            <button type="button" className="exd-nav" aria-label="Previous dependency" aria-keyshortcuts="K" disabled={!canPrev} onClick={() => onMove(-1)}>
              <Icon name="chevronUp" />
            </button>
          </Tip>
          <Tip label="Next dependency" keys={["J"]}>
            <button type="button" className="exd-nav" aria-label="Next dependency" aria-keyshortcuts="J" disabled={!canNext} onClick={() => onMove(1)}>
              <Icon name="chevronDown" />
            </button>
          </Tip>
        </footer>
      </div>
    </DrawerSheet>
  );
}

function CallList({ project, calls, failed, onlyFailed, onRetry }: { project: string; calls: readonly ExampleCall[] | null; failed: boolean; onlyFailed: boolean; onRetry: () => void }) {
  const tz = useTimeZone();
  if (failed) {
    return (
      <div className="dpx-problem" role="alert">
        <p>Couldn’t load example calls.</p>
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  if (!calls) {
    return (
      <div role="status">
        <p className="ps-sr">Loading example calls…</p>
        <ul className="dpx-calls" aria-hidden="true">
          {Array.from({ length: BONES }, (_, i) => (
            <li key={i} className="dpx-call">
              <span className={`trx-bone trx-bone--${i % 3}`} />
              <span className="trx-bone trx-bone--2" />
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (calls.length === 0) {
    return (
      <p className="dpx-none" role="status">
        No stored {onlyFailed ? "failed " : ""}calls. Traces are kept for only some requests, so a counted call may have no example.
      </p>
    );
  }
  const now = Date.now();
  return (
    <ul className="dpx-calls" aria-label="Example calls">
      {calls.map((c) => {
        const href = callHref(project, c);
        const by = calledBy(c, now, tz);
        return (
          <li key={`${c.trace_id} ${c.span_id}`} className="dpx-call">
            <div className="dpx-call__top">
              <Link className="dpx-call__title" href={href} prefetch={false} title={c.title}>
                {c.title}
              </Link>
              {c.failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
              <span className="dpx-call__ms">{callDuration(c.duration_ms)}</span>
            </div>
            {/* Above the title's link, so that its own tooltip shows when it is cut. */}
            <Link className="dpx-call__by" href={href} prefetch={false} tabIndex={-1} title={by}>
              {by}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
