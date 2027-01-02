"use client";

import { useSearchParams } from "next/navigation";
import { type ReactNode, Suspense, use, useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { type DependenciesQuery, clearFacets, closeDrawer, dependenciesApi, dependenciesHref, explorerQuery, facetsSet, parseDependenciesQuery, scopeKey, shownKinds } from "@/lib/dependencies";
import type { AppsAnswer } from "@/lib/dependencies-read";
import { withView } from "@/lib/explore-views";
import { openViewOf } from "@/lib/trace-views";
import { asExploreQuery, compactCount, paramsRecord } from "@/lib/explore-query";
import type { DependencyApp, DependencyKindTotal, NamedApp, QueryRange } from "@/lib/identity";
import { askRoute } from "@/lib/traces";
import { appName } from "@/lib/traffic";
import { Icon } from "../icons";
import { SidePanel } from "../shell/side-panel";
import { ExploreTimeRange } from "../explore/time-range";
import { Tip } from "../explore/tip";
import { isOpenMap, useStored } from "../explore/use-stored";

/** The page's Refresh asks the panel to count again with this window event. */
export const DEPENDENCIES_REFRESH_EVENT = "apilens:dependencies-refresh";
/** The panel's Retry asks the page to read its summary again with this window event. */
export const DEPENDENCIES_SUMMARY_RETRY_EVENT = "apilens:dependencies-summary-retry";

/**
 * The page's summary as it last showed it, for the Kind and Status counts, so the panel makes no read
 * of its own for them: the page's read already counts every kind. `key` is its `scopeKey`; a summary
 * of another state is not the panel's.
 */
type SharedSummary = { key: string; state: "ok"; kinds: DependencyKindTotal[] } | { key: string; state: "failed" };
let shared: SharedSummary | null = null;
const listeners = new Set<() => void>();
export function shareSummary(next: SharedSummary): void {
  if (shared && shared.key === next.key && shared.state === next.state && (next.state === "failed" || (shared.state === "ok" && shared.kinds === next.kinds))) return;
  shared = next;
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
function useSharedKinds(key: string): Read<DependencyKindTotal[]> {
  const s = useSyncExternalStore(subscribe, () => shared, () => null);
  if (!s || s.key !== key) return { state: "loading" };
  return s.state === "ok" ? { state: "ok", data: s.kinds } : { state: "error" };
}

type Field = "kind" | "status" | "app";
const LABELS: Record<Field, string> = { kind: "Kind", status: "Status", app: "App" };
const ORDER: readonly Field[] = ["kind", "status", "app"];
const LIST_MAX = 215;

type Read<T> = { state: "loading" } | { state: "error" } | { state: "ok"; data: T };

/**
 * The Dependencies page's secondary sidebar, as the Traces page's (traces/facets.tsx): Explore's
 * side panel with the time range and the page's facets. It reads the page's filters from the URL
 * and changes them with `pushState`, as the table does, so the two always show one state. Using it
 * closes the drawer, as the filter row does.
 */
export function DependenciesMenu({ project, defaultEnvironment, apps }: { project: string; defaultEnvironment: string; apps: Promise<NamedApp[] | null> }) {
  return (
    <Suspense fallback={<SidePanel title="Dependencies">{null}</SidePanel>}>
      <MenuBody project={project} defaultEnvironment={defaultEnvironment} apps={apps} />
    </Suspense>
  );
}

function MenuBody({ project, defaultEnvironment, apps: appsRead }: { project: string; defaultEnvironment: string; apps: Promise<NamedApp[] | null> }) {
  const names = use(appsRead);
  const params = useSearchParams();
  const q = useMemo(() => parseDependenciesQuery(paramsRecord(new URLSearchParams(params)), defaultEnvironment), [params, defaultEnvironment]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const again = () => setRefresh((n) => n + 1);
    window.addEventListener(DEPENDENCIES_REFRESH_EVENT, again);
    return () => window.removeEventListener(DEPENDENCIES_REFRESH_EVENT, again);
  }, []);
  const go = (next: DependenciesQuery) => {
    const href = withView(dependenciesHref(project, closeDrawer(next)), openViewOf(new URLSearchParams(window.location.search)) || null);
    // As the page's go(): without `window.history.state`, so `useSearchParams` follows.
    if (href !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, "", href);
  };
  return (
    <SidePanel
      title="Dependencies"
      actions={
        facetsSet(q) ? (
          <span className="exf-actions">
            <Tip label="Clear the sidebar's filters">
              <button type="button" className="exf-reset" onClick={() => go(clearFacets(q))}>
                Reset
              </button>
            </Tip>
          </span>
        ) : undefined
      }
    >
      <div className="exf-slot">
        <DependencyFacetPanel project={project} query={q} names={names} onChange={go} refresh={refresh} />
      </div>
    </SidePanel>
  );
}

/** A read of the panel's counts, again when its URL changes or the page refreshes. */
function useCounts<A extends { ok: true }, T>(url: string, pick: (a: A) => T, refresh: number): [Read<T>, () => void] {
  const [read, setRead] = useState<Read<T>>({ state: "loading" });
  const [again, setAgain] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    setRead((r) => (r.state === "ok" ? r : { state: "loading" }));
    askRoute<A>(url, stop.signal).then((a) => {
      if (a !== undefined) setRead(a ? { state: "ok", data: pick(a) } : { state: "error" });
    });
    return () => stop.abort();
    // `pick` is a plain reader of the answer; `refresh` and `again` read the same URL anew.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, refresh, again]);
  return [read, () => setAgain((n) => n + 1)];
}

/**
 * The facets: Kind (calls by kind) and Status (failed calls), from the page's summary of the time,
 * environment, endpoint and app, whatever kind is picked; and App (calls by app), read here for every
 * app, as Explore's lists stay whole. A facet holds one value; ticking another replaces it.
 */
export function DependencyFacetPanel({
  project,
  query: q,
  names,
  onChange,
  refresh,
}: {
  project: string;
  query: DependenciesQuery;
  names: NamedApp[] | null | undefined;
  onChange: (next: DependenciesQuery) => void;
  refresh: number;
}) {
  const [open, setOpen] = useStored<Record<string, boolean>>("apilens.dependencies.facets.open.v1", {}, isOpenMap);
  const isOpen = (f: Field) => open[f] ?? true;
  const toggle = (f: Field) => () => setOpen((m) => ({ ...m, [f]: !isOpen(f) }));
  const kinds = useSharedKinds(scopeKey(project, q));
  const kindsAgain = () => window.dispatchEvent(new Event(DEPENDENCIES_SUMMARY_RETRY_EVENT));
  // Without the app: the App list stays whole.
  const [apps, appsAgain] = useCounts<AppsAnswer, DependencyApp[]>(dependenciesApi(project, { ...clearFacets(q), app: "" }, "apps"), (a) => a.apps ?? [], refresh);
  // The kinds and Failed calls are always there to pick; only their counts wait for the summary.
  const totals = kinds.state === "ok" ? kinds.data : null;
  const failed = totals ? totals.reduce((n, k) => n + k.errors, 0) : null;
  const bodies: Record<Field, ReactNode> = {
    kind: (
      <Fixed label="Kind" failed={kinds.state === "error"} onRetry={kindsAgain}>
        {shownKinds(totals ?? [], q.dep).map(({ kind, label }) => (
          <ValueRow key={kind} label={label} count={totals ? (totals.find((t) => t.kind === kind)?.calls ?? 0) : null} checked={q.dep === kind} onSet={(on) => onChange({ ...q, dep: on ? kind : "" })} />
        ))}
      </Fixed>
    ),
    status: (
      <Fixed label="Status" failed={kinds.state === "error"} onRetry={kindsAgain}>
        <ValueRow label="Failed calls" dot count={failed} checked={q.failedOnly} onSet={(on) => onChange({ ...q, failedOnly: on })} />
      </Fixed>
    ),
    app: (
      <Counted read={apps} onRetry={appsAgain} label="App">
        {(list) =>
          [...list]
            .sort((a, b) => b.calls - a.calls)
            .map((a) => (
              <ValueRow key={a.app_id} label={a.name || appName(names, a.app_id)} count={a.calls} checked={q.app === a.app_id} onSet={(on) => onChange({ ...q, app: on ? a.app_id : "" })} />
            ))
        }
      </Counted>
    ),
  };
  const set: Record<Field, boolean> = { kind: q.dep !== "", status: q.failedOnly, app: q.app !== "" };
  const reset: Record<Field, DependenciesQuery> = { kind: { ...q, dep: "" }, status: { ...q, failedOnly: false }, app: { ...q, app: "" } };
  return (
    <div className="exf exf--x" role="region" aria-label="Filters">
      <div className="exf-scroll">
        <ExploreTimeRange
          query={asExploreQuery(explorerQuery(q))}
          onRange={(r) => onChange({ ...q, range: r.from && r.to ? q.range : (r.range as QueryRange), from: r.from ?? "", to: r.to ?? "" })}
        />
        {ORDER.map((f) => (
          <Facet key={f} label={LABELS[f]} open={isOpen(f)} onToggle={toggle(f)} set={set[f]} onReset={() => onChange(reset[f])}>
            {bodies[f]}
          </Facet>
        ))}
      </div>
    </div>
  );
}

function Facet({ label, open, onToggle, set, onReset, children }: { label: string; open: boolean; onToggle: () => void; set: boolean; onReset: () => void; children: ReactNode }) {
  const id = useId();
  return (
    <section className={`exf-facet${open ? " is-open" : ""}`} aria-labelledby={`${id}-h`}>
      <div className="exf-facet__head">
        <h3 className="exf-facet__title" id={`${id}-h`}>
          <button type="button" aria-expanded={open} aria-controls={`${id}-b`} onClick={onToggle}>
            <Icon name={open ? "chevronDown" : "chevronRight"} />
            <span className="exf-facet__name">{label}</span>
            {set ? (
              <span className="exf-badge" aria-label="1 selected">
                1
              </span>
            ) : null}
          </button>
        </h3>
        {set ? (
          <Tip label={`Reset ${label}`}>
            <button type="button" className="exf-clear" aria-label={`Reset ${label}`} onClick={onReset}>
              Reset
            </button>
          </Tip>
        ) : null}
      </div>
      {open ? (
        <div className="exf-facet__body" id={`${id}-b`}>
          {children}
        </div>
      ) : null}
    </section>
  );
}

/** A facet whose values are known before its counts: the rows at once, and a failed count read says so under them. */
function Fixed({ label, failed, onRetry, children }: { label: string; failed: boolean; onRetry: () => void; children: ReactNode }) {
  return (
    <>
      <ul className="exf-list" aria-label={`${label} values`}>
        {children}
      </ul>
      {failed ? (
        <p className="exf-note">
          Couldn’t load the counts.{" "}
          <button type="button" className="exf-link" onClick={onRetry}>
            Retry
          </button>
        </p>
      ) : null}
    </>
  );
}

/** A facet's list: loading rows, a failure with Retry, nothing in the range, or the rows. */
function Counted<T>({ read, onRetry, label, children }: { read: Read<T>; onRetry: () => void; label: string; children: (data: T) => ReactNode[] }) {
  if (read.state === "error") {
    return (
      <p className="exf-note">
        Couldn’t load the counts.{" "}
        <button type="button" className="exf-link" onClick={onRetry}>
          Retry
        </button>
      </p>
    );
  }
  if (read.state === "loading") {
    return (
      <ul className="exf-list" aria-busy="true" aria-label={`${label} values`}>
        {[0, 1, 2].map((i) => (
          <li key={i} className="exf-item exf-item--skeleton">
            <span className="exl-bone exf-bone-check" />
            <span className="exl-bone" />
          </li>
        ))}
      </ul>
    );
  }
  const rows = children(read.data);
  if (rows.length === 0) {
    return (
      <div className="exf-empty">
        <p>No values in this range</p>
      </div>
    );
  }
  return (
    <ul className="exf-list" aria-label={`${label} values`} style={{ maxHeight: LIST_MAX }}>
      {rows}
    </ul>
  );
}

/** One value: Explore's row (checkbox, label, count, Only on hover); failed calls show Explore's error dot. */
function ValueRow({ label, count, checked, dot = false, onSet }: { label: string; /** Null while it is read. */ count: number | null; checked: boolean; dot?: boolean; onSet: (on: boolean) => void }) {
  const id = useId();
  return (
    <li className={`exf-item${checked ? " is-checked" : ""}`}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onSet(e.target.checked)} />
      <label htmlFor={id} className="exf-label" title={label}>
        {dot ? (
          <span className="exf-level">
            <span className="exf-dot exf-dot--error" aria-hidden="true" />
            <span className="exf-level__name">{label}</span>
          </span>
        ) : (
          <span className="exf-label__text">{label}</span>
        )}
      </label>
      {count === null ? (
        <span className="exf-count" aria-hidden="true">
          <span className="exl-bone" />
        </span>
      ) : (
        <span className="exf-count" title={`${count.toLocaleString("en-US")} calls`}>
          {compactCount(count)}
        </span>
      )}
      <button type="button" className="exf-only" aria-label={`Only ${label}`} onClick={() => onSet(true)}>
        Only
      </button>
    </li>
  );
}
