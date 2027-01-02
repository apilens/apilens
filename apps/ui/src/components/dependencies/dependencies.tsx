"use client";

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type DependenciesQuery,
  type DependencyId,
  type ExampleCall,
  callsKey,
  clearFilters,
  closeDrawer,
  count,
  dependenciesApi,
  dependenciesHref,
  dependencyKey,
  explorerQuery,
  clearRowFilters,
  filterRows,
  rowsFiltered,
  sortRows,
  footerText,
  hasFilters,
  isGrouped,
  noMatch,
  parseDependenciesQuery,
  scopeKey,
  viewKey,
  wider,
} from "@/lib/dependencies";
import type { CallsAnswer, DependenciesAnswer, DependenciesPage, DependenciesSummary, LatencyAnswer, SummaryAnswer, TimeseriesAnswer } from "@/lib/dependencies-read";
import { asExploreQuery, paramsRecord, rangeText } from "@/lib/explore-query";
import { withView } from "@/lib/explore-views";
import type { DependencyLatencyRow, DependencyTimeseries, NamedApp, SavedView } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { openViewOf } from "@/lib/trace-views";
import { LINKS, extLink } from "@/lib/links";
import { tracingDocsUrl } from "@/lib/sdk-setup";
import { askRoute } from "@/lib/traces";
import { useNarrow } from "../explore/explore-app";
import { FilterIcon } from "../explore/filter-icons";
import { useStored } from "../explore/use-stored";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { type Part, ScopeFilters, type Streamed, part, useEnvInUrl, useStreamed } from "../traces/page-parts";
import { DEFAULT_HIDDEN, type DependencyColumn, DependencyTable, isDependencyColumns } from "./dependency-table";
import { ExampleCalls } from "./example-calls";
import { DEPENDENCIES_REFRESH_EVENT, DEPENDENCIES_SUMMARY_RETRY_EVENT, shareSummary } from "./facets";
import { DependencyFilters } from "./filters";
import { DependencyColumnsMenu, DependencyExportMenu } from "./toolbar";
import { DependencyTimeChart } from "./time-chart";
import { DependenciesSaveView, DependenciesViewTitle } from "./views";
import { TimeSummary } from "./time-summary";
import "../explore/explore.css";
import "../explore/explore-filter.css";
import "../traces/traces.css";
import "./dependencies.css";

const ABOUT = "What your requests call and wait for. Counted on every request, not sampled.";

/** What the server reads for one state; a read it does not need is left out. */
export interface DependenciesFirst {
  /** The state, as `dependenciesHref` names it. */
  key: string;
  /** This answer; the router can show one again long after it was read. */
  id: string;
  /** Without a kind it is the summary too. */
  table: Streamed<DependenciesPage>;
  summary?: Streamed<DependenciesSummary>;
  calls?: Streamed<ExampleCall[]>;
  /** The request time over the range, for the chart; keyed by the scope, as the summary. */
  timeseries?: Streamed<DependencyTimeseries>;
}

type Slot = "table" | "summary" | "calls" | "timeseries";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
/** A field that takes its own keys. */
const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
/** Live reads the table, the summary and the chart again this often (Explore's 10 s), while the tab is shown. */
const LIVE_MS = 10_000;

const loading = (key: string) => ({ key, state: "loading" }) as const;

/** The server's answers this tab has had. Back from a trace mounts the page anew with the answer it first had. */
const shown = new Set<string>();

/**
 * Where the request time goes, by dependency, with stored example calls of one in a drawer. As in
 * the trace explorer, the URL is the state, changed with `pushState`, and an answer for an earlier
 * state is never shown. The page has three parts, each read again only when what it shows changes:
 * the summary (every kind), the table (one kind or all) and the example calls. A table of every kind
 * is the summary too, so that is read on its own only while a kind is set.
 */
export function DependenciesView({
  project,
  first,
  defaultEnvironment,
  knownEnvironments,
  environments: environmentsRead,
  apps: appsRead,
  views,
  userId,
  admin,
}: {
  project: string;
  first: DependenciesFirst;
  /** What a URL without `env` reads; the server used the same. */
  defaultEnvironment: string;
  /** Every environment of the project, to tell whether a remembered one still exists. */
  knownEnvironments: readonly string[];
  /** The ones the select lists; null when they could not be read, and then it lists every one. */
  environments: Promise<string[] | null>;
  /** Null when they could not be read. */
  apps: Promise<NamedApp[] | null>;
  /** Saved views of Dependencies; null when they could not be read. */
  views: SavedView[] | null;
  userId: string;
  /** Whether the user may change views shared with the project. */
  admin: boolean;
}) {
  const environments = useStreamed(environmentsRead) ?? knownEnvironments;
  const apps = useStreamed(appsRead);
  const params = useSearchParams();
  const q = useMemo(() => parseDependenciesQuery(paramsRecord(new URLSearchParams(params)), defaultEnvironment), [params, defaultEnvironment]);
  // The open saved view stays in the URL as the filters move, so its title shows they changed.
  const viewId = openViewOf(params);
  /** The page's URL for a state, keeping the open view. */
  const link = (next: DependenciesQuery) => withView(dependenciesHref(project, next), viewId || null);
  // Each names the environment, so two URLs for one state are one key.
  const href = dependenciesHref(project, q);
  const scope = scopeKey(project, q);
  const view = viewKey(project, q);
  const calls = q.open && !isGrouped(q.open) ? callsKey(project, q) : "";

  const [summaryPart, setSummaryPart] = useState<Part<DependenciesSummary>>(loading(scope));
  const [tablePart, setTablePart] = useState<Part<DependenciesPage>>(loading(view));
  const [callsPart, setCallsPart] = useState<Part<ExampleCall[]>>(loading(calls));
  const [chartPart, setChartPart] = useState<Part<DependencyTimeseries>>(loading(scope));
  const [refreshing, setRefreshing] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  /** Whether a refresh is under way, so Live does not start another over it. */
  const refreshingRef = useRef(false);

  const root = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  /** The dependency a person just opened, by its key, until the drawer has taken the focus. */
  const focusOn = useRef<string | null>(null);

  /** Counts the refreshes, and the tables that end one, so only the latest stops the spinner. */
  const refreshes = useRef(0);
  const running = useRef(new Map<Slot, AbortController>());
  /** What the page holds or is reading of the table and the calls, and whether this browser read it. */
  const held = useRef<Record<"table" | "calls" | "chart", { key: string; own: boolean }> | null>(null);
  /** The summary as last set, for reads that end between two renders. */
  const summary = useRef(summaryPart);
  const taken = useRef<DependenciesFirst | null>(null);

  const showSummary = useCallback((p: Part<DependenciesSummary>) => {
    summary.current = p;
    setSummaryPart(p);
  }, []);

  const cancel = useCallback((slot: Slot) => {
    running.current.get(slot)?.abort();
    running.current.delete(slot);
  }, []);

  /**
   * One read in place of the slot's earlier one: the server's when it has one, else the route
   * handler's. Its answer is shown only while nothing took its place.
   */
  const read = useCallback(
    async <T,>(slot: Slot, streamed: Streamed<T> | undefined, ask: (signal: AbortSignal) => Promise<T | null | undefined>, show: (data: T | null) => void) => {
      cancel(slot);
      const stop = new AbortController();
      running.current.set(slot, stop);
      let data: T | null | undefined;
      try {
        data = await streamed;
      } catch {
        data = null;
      }
      if (data === undefined && !stop.signal.aborted) data = await ask(stop.signal);
      if (stop.signal.aborted) return;
      running.current.delete(slot);
      if (data !== undefined) show(data);
    },
    [cancel],
  );

  const readSummary = useCallback(
    (streamed?: Streamed<DependenciesSummary>) =>
      read("summary", streamed, (signal) => askRoute<SummaryAnswer>(dependenciesApi(project, q, "summary"), signal), (page) => showSummary(part(scope, page))),
    [read, showSummary, project, q, scope],
  );
  const readTable = useCallback(
    (streamed?: Streamed<DependenciesPage>) =>
      read("table", streamed, (signal) => askRoute<DependenciesAnswer>(dependenciesApi(project, q), signal), (page) => {
        setTablePart(part(view, page));
        if (q.dep) return;
        // A summary from before outlives a failure.
        if (page || summary.current.state === "loading") showSummary(part(scope, page));
      }),
    [read, showSummary, project, q, view, scope],
  );
  const readChart = useCallback(
    (streamed?: Streamed<DependencyTimeseries>) =>
      read("timeseries", streamed, (signal) => askRoute<TimeseriesAnswer>(dependenciesApi(project, q, "timeseries"), signal), (t) => setChartPart(part(scope, t))),
    [read, project, q, scope],
  );
  const readCalls = useCallback(
    (streamed?: Streamed<ExampleCall[]>) =>
      read("calls", streamed, async (signal) => {
        const a = await askRoute<CallsAnswer>(dependenciesApi(project, q, "calls"), signal);
        return a && a.calls;
      }, (list) => setCallsPart(part(calls, list))),
    [read, project, q, calls],
  );

  useEnvInUrl(params, project, defaultEnvironment, knownEnvironments);

  useEffect(() => {
    // An answer counts only when it arrives, used or not: later it would be an old one. (React's
    // development check mounts twice, and may use its own again.)
    const arrived = taken.current === first ? held.current === null : !shown.has(first.id);
    if (arrived) taken.current = first;
    shown.add(first.id);
    const server = arrived && first.key === href ? first : null;
    const had = held.current;
    held.current ??= { table: { key: "", own: false }, calls: { key: "", own: false }, chart: { key: "", own: false } };
    const now = held.current;

    // What the browser already holds, or is reading, is newer than the server's answer.
    if (now.table.key !== view || (server && !now.table.own)) {
      refreshes.current++;
      setRefreshing(false);
      if (now.table.key !== view) setTablePart(loading(view));
      now.table = { key: view, own: !server };
      if (!had || summary.current.key !== scope) {
        cancel("summary");
        showSummary(loading(scope));
      }
      // Without a kind the table is the summary: one still read on its own has nothing to add, and must not fail it.
      if (!q.dep) cancel("summary");
      const missing = summary.current.state !== "ok" && !running.current.has("summary");
      if (missing) showSummary(loading(scope));
      readTable(server?.table);
      if (q.dep && (missing || server)) readSummary(server?.summary);
    }
    // The chart shows the scope, whatever the kind: a kind only changes which layer is lifted out.
    if (now.chart.key !== scope || (server && !now.chart.own)) {
      if (now.chart.key !== scope) setChartPart(loading(scope));
      now.chart = { key: scope, own: !server };
      readChart(server?.timeseries);
    }
    if (now.calls.key !== calls || (server && calls && !now.calls.own)) {
      // Closing the drawer drops its calls, so opening it again reads them again.
      if (now.calls.key !== calls) setCallsPart(loading(calls));
      now.calls = { key: calls, own: !server };
      if (calls) readCalls(server?.calls);
      else cancel("calls");
    }
  }, [first, href, scope, view, calls, q.dep, cancel, showSummary, readTable, readSummary, readChart, readCalls]);

  useEffect(
    () => () => {
      for (const c of running.current.values()) c.abort();
      running.current.clear();
      held.current = null;
    },
    [],
  );

  const go = (next: DependenciesQuery) => {
    const to = link(next);
    // Without `window.history.state`: its Next.js mark would keep `useSearchParams` from updating.
    if (to !== link(q)) window.history.pushState(null, "", to);
  };

  /** The state the URL holds now, which the last render may not have seen yet. */
  const inUrl = () => parseDependenciesQuery(paramsRecord(new URLSearchParams(window.location.search)), defaultEnvironment);
  /** Whether the entry with the drawer is one this page added. */
  const pushedOpen = useRef(false);
  const drawerOpen = q.open !== null;
  useEffect(() => {
    if (!drawerOpen) pushedOpen.current = false;
  }, [drawerOpen]);

  /** Reads the table again, and the summary too when that is on its own or failed as well; with the chart, the chart too. */
  const readAgain = (withSummary: boolean, withChart = false) => {
    if (held.current) held.current.table.own = true;
    setTablePart((p) => (p.state === "failed" ? loading(view) : p));
    if (summary.current.state === "failed") showSummary(loading(scope));
    if (withChart) {
      if (held.current) held.current.chart.own = true;
      setChartPart((p) => (p.state === "failed" ? loading(scope) : p));
    }
    return Promise.all([readTable(), q.dep && withSummary ? readSummary() : undefined, withChart ? readChart() : undefined]);
  };
  const refresh = async () => {
    refreshingRef.current = true;
    setRefreshing(true);
    // The sidebar counts again too.
    window.dispatchEvent(new Event(DEPENDENCIES_REFRESH_EVENT));
    setLatencyAgain((n) => n + 1);
    const mine = ++refreshes.current;
    await readAgain(true, true);
    if (refreshes.current === mine) {
      setRefreshing(false);
      refreshingRef.current = false;
    }
  };

  // Live, the Explorer's: on by default, the table, the summary and the chart again every 10 s while
  // the tab is shown and no dependency is open; a fixed window has nothing newer, so it pauses there.
  const [live, setLive] = useState(true);
  const canLive = !(q.from && q.to);
  const liveOn = live && canLive;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (!liveOn || drawerOpen) return;
    const t = window.setInterval(() => {
      // Not over a refresh still under way, which a slow read can make last longer than 10 s.
      if (document.visibilityState === "visible" && !refreshingRef.current) void refreshRef.current();
    }, LIVE_MS);
    return () => window.clearInterval(t);
  }, [liveOn, drawerOpen]);

  const at = <T,>(p: Part<T>, key: string): Part<T> => (p.key === key ? p : loading(key));
  const table = at(tablePart, view);
  const time = at(summaryPart, scope);
  const examples = at(callsPart, calls);
  const chart = at(chartPart, scope);
  // The sidebar counts kinds and failed calls from this summary instead of reading its own.
  useEffect(() => {
    if (time.state === "ok") shareSummary({ key: scope, state: "ok", kinds: time.data.kinds });
    else if (time.state === "failed") shareSummary({ key: scope, state: "failed" });
  }, [time, scope]);
  const retrySummary = useRef<() => void>(() => {});
  retrySummary.current = () => {
    showSummary(loading(scope));
    if (q.dep) readSummary();
    else void readAgain(false);
  };
  useEffect(() => {
    const again = () => retrySummary.current();
    window.addEventListener(DEPENDENCIES_SUMMARY_RETRY_EVENT, again);
    return () => window.removeEventListener(DEPENDENCIES_SUMMARY_RETRY_EVENT, again);
  }, []);
  const [hiddenColumns, setHiddenColumns] = useStored<DependencyColumn[]>("apilens.dependencies.columns.hidden.v2", [...DEFAULT_HIDDEN], isDependencyColumns);

  // p95, the Explorer's estimates from stored spans: read only while its column shows or orders the
  // rows, for the table's state (kind included), and again with each refresh.
  const wantLatency = !hiddenColumns.includes("p95") || q.order === "p95";
  const [latency, setLatency] = useState<{ key: string; read: ReadonlyMap<string, DependencyLatencyRow> | "loading" | null }>({ key: "", read: "loading" });
  const [latencyAgain, setLatencyAgain] = useState(0);
  const latencyUrl = dependenciesApi(project, q, "latency");
  useEffect(() => {
    if (!wantLatency) return;
    const stop = new AbortController();
    setLatency((l) => (l.key === view && l.read instanceof Map ? l : { key: view, read: "loading" }));
    askRoute<LatencyAnswer>(latencyUrl, stop.signal).then((a) => {
      if (a !== undefined) setLatency({ key: view, read: a ? new Map(a.dependencies.map((d) => [dependencyKey(d), d])) : null });
    });
    return () => stop.abort();
  }, [wantLatency, latencyUrl, view, latencyAgain]);
  const latencyShown = !wantLatency ? undefined : latency.key === view ? latency.read : "loading";

  /** What the table shows: the rows read, narrowed by the filters of the rows, in the table's order. */
  const rows =
    table.state === "ok"
      ? sortRows(filterRows(table.data.dependencies, q), q.order, (r) => (latencyShown instanceof Map ? (latencyShown.get(dependencyKey(r))?.p95_ms ?? null) : null))
      : null;
  const tz = useTimeZone();
  /** The range for an export's file name: the window's own words when one is fixed. */
  const exportRange = q.from && q.to ? rangeText(asExploreQuery(explorerQuery(q)), tz) : q.range;
  /** Failed only is the one filter of the rows set, which has its own words. */
  const onlyFailed = q.failedOnly && !q.system && !q.target && !q.operation;
  const allFiltered = table.state === "ok" && table.data.dependencies.length > 0 && rows !== null && rows.length === 0;

  // The sidebar toggle, Explore's: folds the shell's menu on wide screens, opens its drawer on phones.
  const narrow = useNarrow();
  const [facetsHidden, setFacetsHidden] = useStored<boolean>("apilens.dependencies.facets.hidden", false, isBool);
  useEffect(() => {
    const menu = document.querySelector<HTMLElement>(".shell-menu");
    if (!menu) return;
    if (facetsHidden && !narrow) menu.setAttribute("data-ex-hidden", "");
    else menu.removeAttribute("data-ex-hidden");
    return () => menu.removeAttribute("data-ex-hidden");
  }, [facetsHidden, narrow]);
  const toggleFacets = () => {
    if (narrow) document.querySelector<HTMLButtonElement>(".tb-menu")?.click();
    else setFacetsHidden(!facetsHidden);
  };
  const sideLabel = narrow || facetsHidden ? "Show filters" : "Hide filters";

  const filtered = hasFilters(q);
  const empty = table.state === "ok" && table.data.dependencies.length === 0;
  const wide = wider(q);
  const nothingYet = empty && !filtered && !table.data.counted;

  /**
   * The drawer's URL, as the Traces drawer's: opening it is a new entry, so Back closes it; another
   * row or choice replaces that entry.
   */
  const goInDrawer = (next: DependenciesQuery) => {
    const to = link(next);
    if (to === `${window.location.pathname}${window.location.search}`) return;
    if (inUrl().open) window.history.replaceState(null, "", to);
    else {
      window.history.pushState(null, "", to);
      pushedOpen.current = true;
    }
  };
  const open = (id: DependencyId) => {
    // Already open: nothing changes that would move the focus.
    if (q.open && dependencyKey(q.open) === dependencyKey(id)) return root.current?.querySelector<HTMLElement>(".dpx-drawer h2")?.focus();
    focusOn.current = dependencyKey(id);
    goInDrawer({ ...q, open: id });
  };
  /** The state a filter changes: without the drawer, which using the filters closes. */
  const closed = closeDrawer(q);
  /** Another part of the page is used: the drawer goes, without an entry for Back to open it again. */
  /** Where the open dependency is among the rows shown, -1 when it is not there. */
  const openKey = q.open ? dependencyKey(q.open) : "";
  const openAt = openKey && rows ? rows.findIndex((r) => dependencyKey(r) === openKey) : -1;
  /** Previous or next row in the drawer: the tab and the calls' choices stay, the focus too. */
  const move = (by: -1 | 1) => {
    // From the URL as it is now: a second key can come before the render of the first.
    const now = inUrl();
    const at = now.open && rows ? rows.findIndex((r) => dependencyKey(r) === dependencyKey(now.open!)) : -1;
    const next = rows?.[at + by];
    if (at < 0 || !next) return;
    const { kind, system, target, operation } = next;
    goInDrawer({ ...now, open: { kind, system, target, operation } });
  };
  const moveRef = useRef(move);
  moveRef.current = move;
  // The open row stays in view as j / k walk the table.
  useEffect(() => {
    if (openKey) root.current?.querySelector('.trx-table tbody tr[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [openKey]);
  // Explore's keys while a dependency is open: j / k and ↓ / ↑ walk the rows. Typing in a field
  // keeps its keys, and so does a tab list or an open menu.
  useEffect(() => {
    if (!openKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented || isTyping(e.target)) return;
      if (!["j", "k", "ArrowDown", "ArrowUp"].includes(e.key) || document.querySelector('[role="menu"], [role="listbox"], dialog[open]')) return;
      e.preventDefault();
      moveRef.current(e.key === "j" || e.key === "ArrowDown" ? 1 : -1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openKey]);

  const dismiss = () => {
    const now = inUrl();
    if (now.open) window.history.replaceState(null, "", link(closeDrawer(now)));
  };
  const close = () => {
    (root.current?.querySelector<HTMLElement>('tr[aria-current="true"] .trx-link') ?? title.current)?.focus();
    // Back over the entry this page added; without one, such as after a link, the entry is replaced.
    if (pushedOpen.current && inUrl().open) {
      pushedOpen.current = false;
      window.history.back();
    } else dismiss();
  };

  return (
    <div ref={root} className="trx dpx">
      {/* The Traces explorer's title row, which is Explore's. */}
      <header className="exr-head trx-head">
        <h1 ref={title} className="exr-title" tabIndex={-1}>
          <DependenciesViewTitle project={project} query={q} defaultEnv={defaultEnvironment} views={views} userId={userId} admin={admin} current={viewId} onSaveNew={() => setSaveOpen(true)} />
        </h1>
        {/* Under the drawer while it is open, so out of reach. */}
        <div className="exr-head__end" role="toolbar" aria-label="Dependencies actions" inert={q.open !== null}>
          <DependenciesSaveView project={project} query={q} defaultEnv={defaultEnvironment} open={saveOpen} onOpen={setSaveOpen} />
          <span className="exr-divider" aria-hidden="true" />
          <Tip label="Refresh dependencies">
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon" aria-label="Refresh dependencies" aria-busy={refreshing || undefined} onClick={refresh}>
              {refreshing ? (
                <span className="ex-tbtn__spin">
                  <Icon name="loader" />
                </span>
              ) : (
                <Icon name="refresh" />
              )}
            </button>
          </Tip>
          <DependencyColumnsMenu hidden={hiddenColumns} onHidden={setHiddenColumns} />
          <DependencyExportMenu project={project} rows={rows} range={exportRange} />
          <Tip label={ABOUT}>
            <button type="button" className="exr-keys" aria-label={`About dependencies: ${ABOUT}`}>
              ?
            </button>
          </Tip>
          <Tip label={!canLive ? "Live needs a relative time range" : liveOn ? "Pause live mode" : "Start live mode"}>
            <button type="button" className={`exr-live${liveOn ? " is-on" : ""}`} aria-label="Live" aria-pressed={liveOn} disabled={!canLive} onClick={() => setLive(!liveOn)}>
              <span className="exr-live__dot" aria-hidden="true" />
              {liveOn ? "Live" : "Paused"}
            </button>
          </Tip>
        </div>
      </header>
      <DependencyFilters
        project={project}
        query={q}
        side={
          <>
            <div className="exr-side">
              <Tip label={sideLabel}>
                <button type="button" className="exr-sidebtn" aria-label={sideLabel} aria-expanded={narrow ? false : !facetsHidden} onClick={toggleFacets}>
                  <Icon name={!narrow && facetsHidden ? "panelOpen" : "panelClose"} />
                </button>
              </Tip>
            </div>
            <span className="exr-divider" aria-hidden="true" />
          </>
        }
        onUse={dismiss}
        href={link}
        rows={table.state === "ok" ? table.data.dependencies : null}
      >
        <ScopeFilters project={project} scope={q} apps={apps} environments={environments} href={(change) => link({ ...closed, ...change })} onChange={(change) => go({ ...closed, ...change })} />
      </DependencyFilters>
      {nothingYet ? (
        <StateBox
          icon={<Icon name="now" />}
          title="No dependencies yet"
          text="Database, HTTP, cache and queue calls appear here once the SDK counts them."
          action={
            <a className="ah-btn ah-btn--secondary ah-btn--sm" {...extLink(tracingDocsUrl(LINKS.docs))}>
              Set up tracing
            </a>
          }
        />
      ) : (
        <>
          {empty ? (
            <StateBox
              icon={<Icon name="explore" />}
              {...noMatch(q, table.data.requests, apps?.find((a) => a.id === q.app)?.name ?? "")}
              action={
                <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => go(filtered ? clearFilters(q) : wide.query)}>
                  {filtered ? "Clear filters" : wide.label}
                </button>
              }
            />
          ) : (
            <>
              {time.state !== "failed" ? (
                <TimeSummary data={time.state === "ok" ? time.data : null} picked={q.dep} />
              ) : table.state === "failed" ? null : (
                <div className="dpx-time dpx-time--failed" role="alert">
                  <p>Couldn’t load request time.</p>
                  <button
                    type="button"
                    className="ah-btn ah-btn--secondary ah-btn--sm"
                    onClick={() => {
                      showSummary(loading(scope));
                      readSummary();
                    }}
                  >
                    Try again
                  </button>
                </div>
              )}
              <DependencyTimeChart
                series={chart.state === "ok" ? chart.data : chart.state === "failed" ? null : "loading"}
                dep={q.dep}
                onRange={(from, to) => go({ ...closed, from, to })}
                onRetry={() => {
                  setChartPart(loading(scope));
                  readChart();
                }}
              />
              {table.state === "failed" ? (
                <StateBox
                  tone="error"
                  icon={<FilterIcon name="triangleAlert" />}
                  title="Couldn’t load dependencies"
                  text="Your filters are kept. Try again, or choose a shorter time range."
                  action={
                    <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => readAgain(time.state === "failed")}>
                      Try again
                    </button>
                  }
                />
              ) : allFiltered ? (
                <StateBox
                  icon={<Icon name="explore" />}
                  title={onlyFailed ? "No dependency with failed calls" : "No dependency matches these filters"}
                  text={onlyFailed ? "None of the dependencies here had a failed call in this time range." : "None of the dependencies read for this time range match the System, Target, Operation or Failed filters."}
                  action={
                    <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => go(clearRowFilters(closed))}>
                      Show every dependency
                    </button>
                  }
                />
              ) : (
                <>
                  <DependencyTable
                    rows={rows}
                    open={q.open}
                    href={(id) => link({ ...q, open: id })}
                    onOpen={open}
                    hidden={hiddenColumns}
                    order={q.order}
                    onOrder={(order) => go({ ...q, order })}
                    latency={latencyShown}
                  />
                  <footer className="exl-foot trx-foot">
                    <p role="status">
                      {table.state !== "ok" || rows === null
                        ? "Loading dependencies…"
                        : onlyFailed
                          ? `${count(rows.length)} with failed calls · ${footerText(table.data.dependencies.length, table.data.more)}`
                          : rowsFiltered(q)
                            ? `${count(rows.length)} of ${footerText(table.data.dependencies.length, 0)} ${rows.length === 1 ? "matches" : "match"}${table.data.more ? ` · ${footerText(table.data.dependencies.length, table.data.more)}` : ""}`
                          : footerText(table.data.dependencies.length, table.data.more)}
                    </p>
                  </footer>
                </>
              )}
            </>
          )}
        </>
      )}
      {q.open ? (
        <ExampleCalls
          project={project}
          query={q}
          apps={apps ?? []}
          href={link}
          onGo={go}
          onTab={(tab) => goInDrawer({ ...q, tab })}
          canPrev={openAt > 0}
          canNext={openAt >= 0 && rows !== null && openAt < rows.length - 1}
          onMove={move}
          dependency={q.open}
          rows={rows}
          calls={examples.state === "ok" ? examples.data : null}
          failed={examples.state === "failed"}
          sort={q.sort}
          onlyFailed={q.failed}
          focusOn={focusOn}
          onSort={(sort) => goInDrawer({ ...q, sort })}
          onOnlyFailed={(failed) => goInDrawer({ ...q, failed })}
          onRetry={() => {
            setCallsPart(loading(calls));
            readCalls();
          }}
          onClose={close}
          onDismiss={dismiss}
        />
      ) : null}
    </div>
  );
}
