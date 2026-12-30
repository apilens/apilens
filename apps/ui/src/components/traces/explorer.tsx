"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { asExploreQuery, paramsRecord, pickedScope, rangeText } from "@/lib/explore-query";
import { useTimeZone } from "@/lib/time-zone-context";
import { withView } from "@/lib/explore-views";
import type { NamedApp, SavedView, TraceShape, TraceTimeline } from "@/lib/identity";
import { sdkSetupPath } from "@/lib/landing";
import { envParam, envToRestore, hasEnv, hrefWithEnv, rememberEnv, rememberedEnv } from "@/lib/scope-defaults";
import { PAGE_SIZE, type TraceRows, type TracesQuery, asRequestTimeline, askRoute, clearFilters, droppedParams, hasFilters, listFooter, parseTracesQuery, rowHref, timelineSummary, tracesApi, tracesHref } from "@/lib/traces";
import { openViewOf } from "@/lib/trace-views";
import type { TraceLinkState } from "@/lib/trace";
import { type OpenTrace, isPlainClick, listSearch, neighborTrace, openTraceOf, parseOpenTrace, withOpenTrace } from "@/lib/trace-drawer";
import type { ShapesAnswer, TimelineAnswer, TraceListAnswer, TraceListPage } from "@/lib/traces-read";
import { TRAFFIC_RANGES, appName } from "@/lib/traffic";
import { useNarrow } from "../explore/explore-app";
import { FilterIcon } from "../explore/filter-icons";
import { PageFilters } from "../explore/page-filters";
import { StatusChart } from "../explore/status-chart";
import { TimeRangeFilter } from "../explore/time-range";
import { useStored } from "../explore/use-stored";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { Tip } from "../explore/tip";
import { ScopePick } from "../traffic/scope-select";
import { TRACES_REFRESH_EVENT } from "./facets";
import { TraceFilterBar } from "./filter-bar";
import { TraceDrawer } from "./trace-drawer";
import { DEFAULT_HIDDEN, TRACE_COLUMNS, type TraceColumn, TraceTable } from "./trace-table";
import { SpansView } from "./spans-view";
import { TraceColumnsMenu, TraceExportMenu } from "./toolbar";
import { TracesSaveView, TracesViewTitle } from "./views";
import "../explore/explore.css";
import "../explore/explore-filter.css";
import "./traces.css";


/**
 * A read the server began and streams when it is done: null when it failed, undefined when the
 * session could not make it, so the browser reads it instead.
 */
type Streamed<T> = Promise<T | null | undefined>;

/** What the server reads for one view; a read the view does not need is left out. */
export interface TracesFirst {
  /** The view, as `tracesHref` names it. */
  key: string;
  /** This answer; the router can show one again long after it was read. */
  id: string;
  list?: Streamed<TraceListPage>;
  chart?: Streamed<TraceTimeline>;
}

/** One read of the page, for the view `key`. */
type Part<T> = { key: string } & ({ state: "loading" | "failed" } | { state: "ok"; data: T });
type Slot = "list" | "chart" | "more";

const part = <T,>(key: string, data: T | null): Part<T> => (data === null ? { key, state: "failed" } : { key, state: "ok", data });

/** The server's answers this tab has had. Back from a trace mounts the page anew with the answer it first had. */
const shown = new Set<string>();

const NOT_STORED = "Fast, successful requests are only sampled, so theirs may not be stored.";
const ABOUT = "Stored traces only. Failed and slow requests are normally kept; the rest are a sample.";
/** The chart while its first read is on its way: no bars yet, so the plot keeps its height. */
const EMPTY_TIMELINE = { from: "", to: "", bucket_seconds: 60, buckets: [] };
const TRY_SHORTER = "Your filters are kept. Try again, or choose a shorter time range.";
/** Live reads the newest traces and the chart again this often (Explore's 10 s), while the tab is shown. */
const LIVE_MS = 10_000;
const isColumn = (v: unknown): v is TraceColumn => TRACE_COLUMNS.some((c) => c.id === v);
const isColumns = (v: unknown): v is TraceColumn[] => Array.isArray(v) && v.every(isColumn);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

/** What a streamed read of the page's own names gave: undefined until it arrives, null when it failed. */
function useStreamed<T>(read: Promise<T | null>): T | null | undefined {
  const [value, setValue] = useState<T | null>();
  useEffect(() => {
    let live = true;
    read.then(
      (v) => live && setValue(v),
      () => live && setValue(null),
    );
    return () => {
      live = false;
    };
  }, [read]);
  return value;
}

/**
 * The trace explorer: stored traces by filter, duration or span name. The URL is the state, changed
 * with `pushState`, so every view has a link and Back returns to the last one. Each view is read
 * once: by the server on arrival, then here, each part on its own. An answer belongs to one view,
 * and one for an earlier view is never shown.
 */
export function TracesExplorer({
  project,
  first,
  defaultEnvironment,
  knownEnvironments,
  environments: environmentsRead,
  apps: appsRead,
  views,
  userId,
  admin,
  rows: rowsMode = "traces",
}: {
  project: string;
  first: TracesFirst;
  /** One row per trace (the Traces page) or per stored span (the Spans page). */
  rows?: TraceRows;
  /** Saved views of Traces; null when they could not be read. */
  views: SavedView[] | null;
  userId: string;
  /** Whether the user may change views shared with the project. */
  admin: boolean;
  /** What a URL without `env` reads; the server used the same. */
  defaultEnvironment: string;
  /** Every environment of the project, to tell whether a remembered one still exists. */
  knownEnvironments: readonly string[];
  /** The ones the select lists; null when they could not be read, and then it lists every one. */
  environments: Promise<string[] | null>;
  /** Null when they could not be read. */
  apps: Promise<NamedApp[] | null>;
}) {
  const tz = useTimeZone();
  const environments = useStreamed(environmentsRead) ?? knownEnvironments;
  const apps = useStreamed(appsRead);
  const params = useSearchParams();
  // The list reads its own parameters only: opening a trace in the drawer leaves the view as it is.
  const ownSearch = useMemo(() => listSearch(params.toString()), [params]);
  // Span-name search is gone from the page; an old link's `q` is not read.
  const q = useMemo(() => ({ ...parseTracesQuery(paramsRecord(new URLSearchParams(ownSearch)), defaultEnvironment, rowsMode), q: "" }), [ownSearch, defaultEnvironment, rowsMode]);
  const spansView = rowsMode === "spans";
  /** Spans view: the rows on screen (as their trace links), and a count that reads it again. */
  const [spanLinks, setSpanLinks] = useState<string[]>([]);
  const [spanTick, setSpanTick] = useState(0);
  const opened = useMemo(() => parseOpenTrace(paramsRecord(new URLSearchParams(params))), [params]);
  // Always names the environment, so two URLs for one view are one key.
  const key = tracesHref(project, q);

  const [list, setList] = useState<Part<TraceListPage>>({ key: first.key, state: "loading" });
  const [chart, setChart] = useState<Part<TraceTimeline>>({ key: first.key, state: "loading" });
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const [refreshing, setRefreshing] = useState(false);

  /** Counts the refreshes, and the views that end one, so only the latest stops the spinner. */
  const refreshes = useRef(0);
  const running = useRef(new Map<Slot, AbortController>());
  /** The view the page holds or is reading, whether this browser read it, and the server's last new answer. */
  const held = useRef<string | null>(null);
  const own = useRef(false);
  const taken = useRef<TracesFirst | null>(null);

  const cancel = useCallback(() => {
    for (const c of running.current.values()) c.abort();
    running.current.clear();
  }, []);

  const ask = useCallback(<A extends { ok: true }>(slot: Slot, url: string) => {
    running.current.get(slot)?.abort();
    const stop = new AbortController();
    running.current.set(slot, stop);
    return askRoute<A>(url, stop.signal);
  }, []);

  const readList = useCallback(async () => {
    const a = await ask<TraceListAnswer>("list", tracesApi(project, q));
    if (a !== undefined) setList(part<TraceListPage>(key, a));
  }, [ask, project, q, key]);
  const readChart = useCallback(async () => {
    const a = await ask<TimelineAnswer>("chart", tracesApi(project, q, "timeline"));
    if (a !== undefined) setChart(part(key, a && a.timeline));
  }, [ask, project, q, key]);
  const readView = useCallback(() => Promise.all([readList(), readChart()]), [readList, readChart]);

  /** Shows a read of the server when it arrives, unless something newer took its place. */
  const take = useCallback(<T,>(slot: Slot, read: Streamed<T> | undefined, show: (p: Part<T>) => void, ownRead: () => void) => {
    if (!read) return;
    const stop = new AbortController();
    running.current.set(slot, stop);
    read.then(
      (data) => {
        if (stop.signal.aborted) return;
        if (data === undefined) ownRead();
        else show(part(key, data));
      },
      () => {
        if (!stop.signal.aborted) show(part<T>(key, null));
      },
    );
  }, [key]);

  // A URL without an environment gets one: the last this person picked here, else the default. It
  // replaces the entry, so Back never lands on a URL that reads another environment. Nothing is
  // remembered, because nobody picked it. (EnvMemory cannot do this: it misses `pushState`.)
  useEffect(() => {
    if (hasEnv(paramsRecord(new URLSearchParams(params)))) return;
    const env = envToRestore(rememberedEnv(project), defaultEnvironment, knownEnvironments) ?? envParam(defaultEnvironment);
    // After this commit's effects: on a full load the router starts to follow the history in one of
    // them, and Back would skip an entry replaced before that.
    const timer = window.setTimeout(() => window.history.replaceState(null, "", hrefWithEnv(`${window.location.pathname}${window.location.search}`, env)), 0);
    return () => window.clearTimeout(timer);
  }, [params, project, defaultEnvironment, knownEnvironments]);

  useEffect(() => {
    // An answer counts only when it arrives, used or not: later it would be an old one. (React's
    // development check mounts twice, and may use its own again.)
    // The Spans view reads its own rows (SpansView); the trace list is not read for it.
    if (spansView) return;
    const arrived = taken.current === first ? held.current === null : !shown.has(first.id);
    if (arrived) taken.current = first;
    shown.add(first.id);
    const answered = arrived && first.key === key;
    // The view is already here, or being read here: then the server's answer comes too late.
    if (held.current === key && (!answered || own.current)) return;
    cancel();
    setMore("idle");
    refreshes.current++;
    setRefreshing(false);
    const again = held.current === key;
    held.current = key;
    own.current = !answered;
    if (!again) {
      // A part may still hold this view from before; it is read again, so its old rows go.
      setList({ key, state: "loading" });
      setChart({ key, state: "loading" });
    }
    if (answered) {
      // Each part shows as soon as its own read is done.
      take("list", first.list, setList, readList);
      take("chart", first.chart, setChart, readChart);
    } else {
      readView();
    }
  }, [key, first, cancel, take, readList, readChart, readView, spansView]);

  useEffect(
    () => () => {
      cancel();
      held.current = null;
    },
    [cancel],
  );

  // The open saved view stays in the URL as the filters move, so its title shows they changed.
  const viewId = openViewOf(params);
  const go = (next: TracesQuery) => {
    const href = withView(tracesHref(project, next), viewId || null);
    // Without `window.history.state`: its Next.js mark would keep `useSearchParams` from updating.
    if (href !== withView(key, viewId || null)) window.history.pushState(null, "", href);
  };

  /**
   * The drawer's URL: opening a trace from the closed list is a new entry, so Back closes it; once
   * open, another trace, span or Close replaces it. Close goes back when the entry is the one this
   * page added, so Back does not open it again.
   */
  const pushedOpen = useRef(false);
  useEffect(() => {
    if (!opened) pushedOpen.current = false;
  }, [opened]);
  const here = () => `${window.location.pathname}${window.location.search}`;
  const openTrace = useCallback((next: OpenTrace) => {
    const href = withOpenTrace(here(), next);
    if (href === here()) return;
    if (parseOpenTrace(paramsRecord(new URLSearchParams(window.location.search)))) window.history.replaceState(null, "", href);
    else {
      window.history.pushState(null, "", href);
      pushedOpen.current = true;
    }
  }, []);
  /** `back` false for a click outside the drawer: whatever the click does next may add its own entry, which a pending Back would undo. */
  const closeTrace = useCallback((back = true) => {
    if (!parseOpenTrace(paramsRecord(new URLSearchParams(window.location.search)))) return;
    if (back && pushedOpen.current) {
      pushedOpen.current = false;
      window.history.back();
    } else window.history.replaceState(null, "", withOpenTrace(here(), null));
  }, []);
  const closeNow = useCallback(() => closeTrace(true), [closeTrace]);
  const goInTrace = useCallback(
    (link: TraceLinkState) => {
      if (opened) window.history.replaceState(null, "", withOpenTrace(here(), { traceId: opened.traceId, ...link }));
    },
    [opened],
  );
  /** A row's link: a plain click opens it in the drawer, others (new tab, middle click) open its page. */
  const onRowOpen = useCallback(
    (href: string, e: MouseEvent<HTMLAnchorElement>) => {
      const next = isPlainClick(e) ? openTraceOf(href) : null;
      if (!next) return;
      e.preventDefault();
      openTrace(next);
    },
    [openTrace],
  );

  const refresh = async () => {
    cancel();
    own.current = true;
    setMore("idle");
    setRefreshing(true);
    window.dispatchEvent(new Event(TRACES_REFRESH_EVENT));
    if (spansView) {
      setSpanTick((n) => n + 1);
      setRefreshing(false);
      return;
    }
    const again = <T,>(p: Part<T>): Part<T> => (p.state === "failed" ? { key, state: "loading" } : p);
    setList(again);
    setChart(again);
    const mine = ++refreshes.current;
    await readView();
    if (refreshes.current === mine) setRefreshing(false);
  };

  // Live, Explore's: on by default, the newest traces and the chart again every 10 s while the tab is
  // shown and no trace is open; a fixed window has nothing newer, so it pauses there.
  const [live, setLive] = useState(true);
  const canLive = !(q.from && q.to);
  const liveOn = live && canLive;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const drawerOpen = opened !== null;
  useEffect(() => {
    if (!liveOn || drawerOpen) return;
    const t = window.setInterval(() => {
      // Rows read further down stay put: a refresh would take the list back to its first page.
      if (document.visibilityState === "visible" && !extendedRef.current) void refreshRef.current();
    }, LIVE_MS);
    return () => window.clearInterval(t);
  }, [liveOn, drawerOpen]);

  const [hidden, setHidden] = useStored<TraceColumn[]>("apilens.traces.columns.hidden.v2", [...DEFAULT_HIDDEN], isColumns);
  const [saveOpen, setSaveOpen] = useState(false);
  // The sidebar toggle, Explore's: folds the shell's menu (the facets) on wide screens, opens its drawer on phones.
  const narrow = useNarrow();
  const [facetsHidden, setFacetsHidden] = useStored<boolean>("apilens.traces.facets.hidden", false, isBool);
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

  const at = <T,>(p: Part<T>): Part<T> => (p.key === key ? p : { key, state: "loading" });
  const rows = at(list);
  // The Timeline cells' spans, read for the rows on screen in pages of 100 (null when a read failed).
  const [shapes, setShapes] = useState<ReadonlyMap<string, TraceShape | null>>(() => new Map());
  const shapesStop = useRef(new AbortController());
  useEffect(() => {
    shapesStop.current = new AbortController();
    return () => shapesStop.current.abort();
  }, []);
  const asked = useRef(new Set<string>());
  const shownIds = rows.state === "ok" ? rows.data.traces.map((r) => r.trace_id) : [];
  const missing = shownIds.filter((id) => !asked.current.has(id));
  const missingKey = missing.join(",");
  useEffect(() => {
    if (!missingKey || hidden.includes("timeline")) return;
    const ids = missingKey.split(",");
    for (const id of ids) asked.current.add(id);
    // Not aborted when the ids change: marking them asked changes them at once. Only leaving the page stops it.
    const stop = shapesStop.current;
    (async () => {
      for (let i = 0; i < ids.length; i += 100) {
        const page = ids.slice(i, i + 100);
        const url = `${tracesApi(project, q, "shapes")}&${page.map((id) => `trace_id=${id}`).join("&")}`;
        const a = await askRoute<ShapesAnswer>(url, stop.signal);
        if (a === undefined) {
          for (const id of page) asked.current.delete(id);
          return;
        }
        setShapes((m) => {
          const next = new Map(m);
          const got = new Map((a?.traces ?? []).map((t) => [t.trace_id, t]));
          for (const id of page) next.set(id, a ? (got.get(id) ?? null) : null);
          return next;
        });
      }
    })();
    // q only scopes the read's window; the ids decide what is read.
    // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  }, [missingKey, hidden, project]);
  const extendedRef = useRef(false);
  extendedRef.current = rows.state === "ok" && rows.data.traces.length > PAGE_SIZE;
  const bars = at(chart);

  const loadMore = async () => {
    // A refresh is about to replace the list, and this page would not follow the new one.
    if (rows.state !== "ok" || !rows.data.next_cursor || more === "loading" || refreshing) return;
    setMore("loading");
    const a = await ask<TraceListAnswer>("more", tracesApi(project, q, "", rows.data.next_cursor));
    if (a === undefined) return;
    setMore(a ? "idle" : "failed");
    if (!a) return;
    setList((p) => {
      if (p.key !== key || p.state !== "ok") return p;
      const seen = new Set(p.data.traces.map((r) => r.trace_id));
      return { ...p, data: { ...p.data, traces: [...p.data.traces, ...a.traces.filter((r) => !seen.has(r.trace_id))], total: a.total, next_cursor: a.next_cursor } };
    });
  };

  // The traces the drawer walks with previous / next: the rows of the table on screen, as their links open them.
  const shownTraces = useMemo<OpenTrace[]>(() => {
    const links = spansView ? spanLinks : rows.state === "ok" ? rows.data.traces.map((r) => rowHref(project, r)) : [];
    return links.flatMap((href) => openTraceOf(href) ?? []);
  }, [rows, project, spansView, spanLinks]);
  const moveTrace = useCallback(
    (delta: number) => {
      const next = opened && neighborTrace(shownTraces, opened.traceId, delta);
      if (!next) return;
      openTrace(next);
    },
    [opened, shownTraces, openTrace],
  );
  // The open trace's row stays in view as previous / next walk the list.
  const openId = opened?.traceId ?? null;
  useEffect(() => {
    if (openId) document.querySelector(".trx-table tbody tr[aria-selected='true']")?.scrollIntoView({ block: "nearest" });
  }, [openId]);
  // Explore's keys while a trace is open: Esc closes it, j / k (and ↑ / ↓ outside the waterfall's
  // tree, which uses them itself) walk the list. Typing in a field keeps its keys; an open menu takes Esc.
  useEffect(() => {
    if (!openId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented || isTyping(e.target)) return;
      if (e.key === "Escape") {
        if (document.querySelector(".org-pop, .ext-pop, .ah-dialog[open]")) return;
        closeNow();
        return;
      }
      const arrow = e.key === "ArrowDown" || e.key === "ArrowUp";
      if (!(arrow || e.key === "j" || e.key === "k") || (arrow && (e.target as Element | null)?.closest?.("[role='tree']"))) return;
      e.preventDefault();
      moveTrace(e.key === "ArrowDown" || e.key === "j" ? 1 : -1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openId, closeNow, moveTrace]);

  const filtered = hasFilters(q);
  const dropped = useMemo(() => droppedParams(new URLSearchParams(params), q), [params, q]);
  const empty = rows.state === "ok" && rows.data.traces.length === 0;
  const noneLately = empty && !filtered && !rows.data.stored;

  const head = (
    <TracesHead
      title={<TracesViewTitle project={project} query={q} defaultEnv={defaultEnvironment} views={views} userId={userId} admin={admin} current={viewId} onSaveNew={() => setSaveOpen(true)} />}
      rows={
        // Traces | Spans: the same page and filters, one row per trace or per stored span (its own path).
        <nav className="trx-rows" aria-label="Rows">
          {(["traces", "spans"] as const).map((r) => (
            <Link key={r} className="trx-rows__opt" href={tracesHref(project, { ...q, rows: r })} scroll={false} prefetch={false} aria-current={r === rowsMode ? "page" : undefined}>
              {r === "traces" ? "Traces" : "Spans"}
            </Link>
          ))}
        </nav>
      }
    >
      <TracesSaveView project={project} query={q} defaultEnv={defaultEnvironment} open={saveOpen} onOpen={setSaveOpen} />
      <span className="exr-divider" aria-hidden="true" />
      <Tip label="Refresh traces">
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon" aria-label="Refresh traces" aria-busy={refreshing || undefined} onClick={refresh}>
          {refreshing ? (
            <span className="ex-tbtn__spin">
              <Icon name="loader" />
            </span>
          ) : (
            <Icon name="refresh" />
          )}
        </button>
      </Tip>
      {spansView ? null : (
        <>
          <TraceColumnsMenu hidden={hidden} onHidden={setHidden} />
          <TraceExportMenu project={project} query={q} rangeLabel={rangeText(asExploreQuery(q), tz)} />
        </>
      )}
      <Tip label={ABOUT}>
        <button type="button" className="exr-keys" aria-label={`About traces: ${ABOUT}`}>
          ?
        </button>
      </Tip>
      <Tip label={!canLive ? "Live needs a relative time range" : liveOn ? "Pause live mode" : "Start live mode"}>
        <button type="button" className={`exr-live${liveOn ? " is-on" : ""}`} aria-label="Live" aria-pressed={liveOn} disabled={!canLive} onClick={() => setLive(!liveOn)}>
          <span className="exr-live__dot" aria-hidden="true" />
          {liveOn ? "Live" : "Paused"}
        </button>
      </Tip>
    </TracesHead>
  );

  return (
    <>
      <div className="trx">
        {head}
        {/* The filter row, Explore's: the sidebar toggle, a hairline, then the filter bar. */}
        <div className="exr-tools" role="toolbar" aria-label="Filters">
          <div className="exr-side">
            <Tip label={sideLabel}>
              <button type="button" className="exr-sidebtn" aria-label={sideLabel} aria-expanded={narrow ? false : !facetsHidden} onClick={toggleFacets}>
                <Icon name={!narrow && facetsHidden ? "panelOpen" : "panelClose"} />
              </button>
            </Tip>
          </div>
          <span className="exr-divider" aria-hidden="true" />
          <div className="exr-filter">
            {/* App, Environment and Time range: the page filters, joined, as Explore's (PageFilters). */}
            <PageFilters>
          {/* Shown while the apps are read or when they could not be, so the row never shifts. */}
          <ScopePick
            field="app"
            picked={q.app}
            values={apps ? apps.map((a) => ({ value: a.id })) : null}
            label={(v) => (apps === undefined ? "App" : appName(apps, v))}
            href={(app) => tracesHref(project, { ...q, app })}
            icon="box"
            unread={apps === undefined ? "Loading apps…" : "Couldn’t load the apps."}
            onPick={(app) => go({ ...q, app })}
          />
          <ScopePick
            field="env"
            picked={q.env}
            values={environments.map((value) => ({ value }))}
            label={(v) => v}
            href={(env) => tracesHref(project, { ...q, env })}
            icon="layers"
            unread=""
            onPick={(env) => {
              rememberEnv(project, envParam(env));
              go({ ...q, env });
            }}
          />
                      <TimeRangeFilter
                query={asExploreQuery(q)}
                onRange={(r) => {
                  const s = pickedScope(r, TRAFFIC_RANGES);
                  go("range" in s ? { ...q, range: s.range as TracesQuery["range"], from: "", to: "" } : { ...q, ...s });
                }}
              />
            </PageFilters>
            <TraceFilterBar
              project={project}
              query={q}
              href={(next) => withView(tracesHref(project, next), viewId || null)}
              navigate={(href) => {
                // As go(): history only, without Next's mark, so useSearchParams follows.
                if (href !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, "", href);
              }}
            />
          </div>
        </div>
        {dropped.length ? (
          <p className="trx-note is-warn" role="status">
            <FilterIcon name="triangleAlert" />
            Left out of this link because it can’t be read: {dropped.join(", ")}. Add the filter again from Add filter.
          </p>
        ) : null}
        {spansView ? (
          <SpansView project={project} query={q} refresh={spanTick} openId={openId} onOpen={onRowOpen} onLinks={setSpanLinks} go={go} />
        ) : empty ? (
          noneLately ? (
            // Older traces may still be kept, so this does not say that none was ever sent.
            <StateBox
              icon={<Icon name="now" />}
              title="No traces stored yet"
              text="Nothing was stored in the last 7 days. Traces appear once your app sends spans; if you expected some, check your SDK setup."
              action={
                <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={sdkSetupPath(project)}>
                  Set up tracing
                </Link>
              }
            />
          ) : filtered ? (
            <NoMatch title="No stored traces match" action="Clear filters" onAction={() => go(clearFilters(q))} />
          ) : (
            <NoMatch title="No stored traces match" action="Show the last 7 days" onAction={() => go({ ...q, range: "7d", from: "", to: "", env: "" })} />
          )
        ) : (
          <>
            {rows.state === "failed" && bars.state === "failed" ? null : (
              <StatusChart
                kind="traces"
                timeline={bars.state === "ok" ? asRequestTimeline(bars.data) : bars.state === "failed" ? null : EMPTY_TIMELINE}
                shown={new Set(q.outcome === "ok" ? ["2xx"] : q.outcome === "error" ? ["5xx"] : ["2xx", "5xx"]) as ReadonlySet<"2xx" | "5xx">}
                onRange={(from, to) => go({ ...q, from, to })}
                levels={{
                  success: { count: bars.state === "ok" ? bars.data.total - bars.data.failed : null, state: q.outcome === "ok" ? "on" : "off" },
                  error: { count: bars.state === "ok" ? bars.data.failed : null, state: q.outcome === "error" ? "on" : "off" },
                }}
                onLevel={(l) => {
                  const pick = l === "success" ? "ok" : "error";
                  go({ ...q, outcome: q.outcome === pick ? "" : pick });
                }}
                summary={bars.state === "ok" ? timelineSummary(bars.data) : null}
              />
            )}
            {rows.state === "failed" ? (
              <Failure
                title="Couldn’t load traces"
                onRetry={() => {
                  setList({ key, state: "loading" });
                  readList();
                  // With both gone there is one button for them.
                  if (bars.state === "failed") {
                    setChart({ key, state: "loading" });
                    readChart();
                  }
                }}
              />
            ) : (
              <>
                <TraceTable project={project} hide={hidden} shapes={shapes} rows={rows.state === "ok" ? rows.data.traces : null} sort={q.sort} onSort={(sort) => go({ ...q, sort })} onEnd={more === "idle" ? loadMore : undefined} openId={openId} onOpen={onRowOpen} />
                {/* Explore's footer: the count on the left; the next page loads as the last rows come into view. */}
                <footer className="exl-foot trx-foot">
                  <p role="status">{rows.state !== "ok" ? "Loading traces…" : listFooter(rows.data.traces.length, rows.data.total)}</p>
                  {more === "loading" ? (
                    <span className="exl-more" role="status">
                      <span className="ex-tbtn__spin">
                        <Icon name="loader" />
                      </span>
                      Loading more…
                    </span>
                  ) : more === "failed" ? (
                    <button type="button" className="exf-link exl-more" onClick={loadMore}>
                      Couldn’t load more. Try again
                    </button>
                  ) : null}
                </footer>
              </>
            )}
          </>
        )}
      </div>
      {opened ? (
        <TraceDrawer
          project={project}
          open={opened}
          canPrev={neighborTrace(shownTraces, opened.traceId, -1) !== null}
          canNext={neighborTrace(shownTraces, opened.traceId, 1) !== null}
          onMove={moveTrace}
          onGo={goInTrace}
          onClose={closeNow}
          onDismiss={() => closeTrace(false)}
        />
      ) : null}
    </>
  );
}

/** The title row, Explore's: the page's name with what its traces are, its scopes, then its actions. */
function TracesHead({ title, rows, children }: { title: ReactNode; rows: ReactNode; children: ReactNode }) {
  return (
    <header className="exr-head trx-head">
      <h1 className="exr-title">{title}</h1>
      {rows}
      <div className="exr-head__end" role="toolbar" aria-label="Traces actions">
        {children}
      </div>
    </header>
  );
}

function NoMatch({ title, action, onAction }: { title: string; action: string; onAction: () => void }) {
  return (
    <StateBox
      icon={<Icon name="explore" />}
      title={title}
      text={NOT_STORED}
      action={
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onAction}>
          {action}
        </button>
      }
    />
  );
}

function Failure({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <StateBox
      tone="error"
      icon={<FilterIcon name="triangleAlert" />}
      title={title}
      text={TRY_SHORTER}
      action={
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onRetry}>
          Try again
        </button>
      }
    />
  );
}
