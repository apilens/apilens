"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { shownPath } from "@/lib/first-data";
import { formatBytes, latencyTone, rowKey, stampText, statusClass } from "@/lib/explore";
import { type ColumnId, type ColumnPrefs, DEFAULT_PREFS, autoHidden, isPrefs, readPrefs } from "@/lib/explore-columns";
import { exportFileName, neighborId, rangeKeys, toCsv, toJson, windowAround } from "@/lib/explore-detail";
import {
  type Cond,
  type ExploreQuery,
  type ExploreRange,
  LIVE_POLL_MS,
  URL_DEBOUNCE_MS,
  exploreUrl,
  isCustom,
  LEVELS,
  levelState,
  onlyValue,
  toggleLevel,
  rangeSentence,
  rangeText,
  routeSearch,
  shownClasses,
  withCodeLevels,
} from "@/lib/explore-query";
import { logPoll } from "@/lib/explore";
import { exploreSummary, timelinePoll, timelineTotals } from "@/lib/explore-timeline";
import { withView } from "@/lib/explore-views";
import { githubRepo, githubUrlOf } from "@/lib/github-links";
import type { ReleaseMarker } from "@/lib/release-markers";
import type { Environment, NamedApp, RequestRow, RequestTimeline, SavedView } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { formatLatency } from "@/lib/traffic";
import { Icon } from "../icons";
import { AppNamesProvider } from "./app-names";
import { ColumnsMenu } from "./columns-menu";
import { CopyAction } from "../copy-action";
import { download, ExportMenu } from "./export-dialog";
import { filterActions } from "./field-actions";
import { FieldMenu } from "./field-menu";
import { GitHubRepoProvider, githubAction } from "./github";
import { FacetPanel, useFieldCounts } from "./facets";
import { PageFilters } from "./page-filters";
import { TimeRangeFilter } from "./time-range";
import { ScopeSelect } from "./scope-select";
import { LogTable } from "./log-table";
import { PillBar } from "./pill-bar";
import { RequestDrawer, RequestPanel } from "./request-panel";
import { requestPageUrl } from "@/lib/request-detail";
import { Shortcuts } from "./shortcuts";
import { Tip } from "./tip";
import { FACETS_ACTIONS_ID, FACETS_SLOT_ID } from "./slots";
import { StatusChart } from "./status-chart";
import { useStored } from "./use-stored";
import { SaveView, ViewTitle, exploreSurface, rememberedDefault } from "./views-menu";
import { Notice } from "../notice";

/** At and under this viewport width the shell's sidebar (and so the facets) sits in its drawer (shell.css). */
const DRAWER_AT = 860;
/** How many of its own URL writes the page recognises when the server answers with them. */
const SENT_KEPT = 8;
/** How long after F the C of "F then C" (clear filters) counts. */
const CHORD_MS = 1000;

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const m = window.matchMedia(`(max-width: ${DRAWER_AT}px)`);
    const read = () => setNarrow(m.matches);
    read();
    m.addEventListener("change", read);
    return () => m.removeEventListener("change", read);
  }, []);
  return narrow;
}

/** An element of the shell's Explore sidebar (ExploreMenu) to portal into, once mounted. */
function useSlot(id: string): HTMLElement | null {
  const [el, setEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setEl(document.getElementById(id)), [id]);
  return el;
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

/** The URL of `q` without the open request, to tell whether two states read the same rows. */
const dataUrl = (project: string, q: ExploreQuery) => exploreUrl(project, { ...q, id: undefined });

/**
 * Explore (#585, revamped after Supabase Unified Logs in #1052 and #1061): the facets in the
 * shell's secondary sidebar (portalled into ExploreMenu's slots; the Time Range is their first
 * facet), then a full-height page of one toolbar row (the sidebar toggle, the filter box, then
 * Refresh, Columns, Export and Live), the 60px chart
 * and the request table; a request opens in a drawer over the page from the right. The state
 * (range or window, conditions) lives here and in the URL: a change shows at once, and the URL
 * follows 250ms later (replace, so typing does not fill the history), which reads the rows again
 * on the server while the chart and table fade. Live (on by default) reads newer rows every 10 s;
 * picking a range pauses it. Keyboard: Shift+F or / the filter bar, F then C clears filters, ⇧R
 * refreshes, ⇧E exports, ⌘J Live, ⌘U resets the columns.
 */
export function ExploreApp({
  project,
  apps,
  environments = null,
  query,
  rows: initialRows,
  cursor: initialCursor,
  timeline: initialTimeline,
  now: serverNow,
  views,
  userId,
  admin = false,
  view: initialView,
  notice,
  repositoryUrl = null,
}: {
  project: string;
  apps: NamedApp[] | null;
  /** Project settings › Environments (order, hidden); null when they could not be read. */
  environments?: Environment[] | null;
  query: ExploreQuery;
  rows: RequestRow[] | null;
  cursor: string;
  timeline: RequestTimeline | null;
  now: number;
  views: SavedView[] | null;
  userId: string;
  /** A project admin, who may change and delete views shared with the project. */
  admin?: boolean;
  /** The saved view the URL names (`?view=`); null on a fresh visit. */
  view: string | null;
  notice?: ReactNode;
  /** The project's repository link; a GitHub one links releases and commits to GitHub. */
  repositoryUrl?: string | null;
}) {
  const router = useRouter();
  const repo = useMemo(() => githubRepo(repositoryUrl), [repositoryUrl]);
  const tz = useTimeZone();
  const narrow = useNarrow();
  const [pending, startTransition] = useTransition();
  const [q, setQ] = useState<ExploreQuery>(query);
  const qRef = useRef(q);
  qRef.current = q;
  const sent = useRef<string[]>([dataUrl(project, query)]);
  const timer = useRef(0);
  const filterInput = useRef<HTMLInputElement>(null);

  const [rows, setRows] = useState<RequestRow[] | null>(initialRows);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [cursor, setCursor] = useState(initialCursor);
  const [timeline, setTimeline] = useState<RequestTimeline | null>(initialTimeline);
  const [now, setNow] = useState(serverNow);
  const [loadingMore, setLoadingMore] = useState(false);
  /** The last Load more failed: the button says so and the next click retries. */
  const [moreFailed, setMoreFailed] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const [live, setLive] = useState(true);
  const [dimBefore, setDimBefore] = useState<number | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelectedState] = useState<ReadonlySet<string>>(() => new Set());
  // The selection as of the last key press: a held Shift+↑/↓ repeats faster than React renders,
  // and each press must extend the range the previous one made, not start a new one.
  const selectedNow = useRef(selected);
  selectedNow.current = selected;
  const setSelected = (next: ReadonlySet<string> | ((s: ReadonlySet<string>) => ReadonlySet<string>)) => {
    const value = typeof next === "function" ? next(selectedNow.current) : next;
    selectedNow.current = value;
    setSelectedState(value);
  };
  const anchor = useRef<string | null>(null);
  const facetSlot = useSlot(FACETS_SLOT_ID);
  const [shortcuts, setShortcuts] = useState(false);
  const toolsEnd = useRef<HTMLDivElement>(null);
  const exportBtn = useRef<HTMLButtonElement>(null);
  const [facetsHidden, setFacetsHidden] = useStored<boolean>("apilens.explore.facets.hidden", false, (v): v is boolean => typeof v === "boolean");
  const actionSlot = useSlot(FACETS_ACTIONS_ID);
  const [storedPrefs, setPrefs] = useStored<ColumnPrefs>("apilens.explore.columns", DEFAULT_PREFS, isPrefs);
  const prefs = readPrefs(storedPrefs);
  // The saved view the page is on (`?view=`): none on a fresh visit, set by opening or saving one;
  // every URL the page writes keeps it, so a reload or a shared link stays on the view.
  const [currentView, setCurrentView] = useState<string | null>(initialView);
  const viewRef = useRef(currentView);
  viewRef.current = currentView;
  useEffect(() => setCurrentView(initialView), [initialView]);
  const [saveOpen, setSaveOpen] = useState(false);
  const viewSurface = exploreSurface(project, q);
  // The default view keeps its filters in this browser. Opening Explore without any (from the
  // sidebar, a bookmark, a new tab) brings back the last ones. Read before the views menu stores
  // the page as it opened, and only once: clearing the filters here stays cleared.
  const [lastDefault] = useState(() => (typeof window === "undefined" ? null : rememberedDefault(viewSurface.base)));
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const params = new URLSearchParams(window.location.search);
    // The range and environment the sidebar carries over from the last page are not filters.
    const set = [...params.keys()].some((k) => k !== "range" && k !== "env");
    if (set || !lastDefault?.includes("?") || lastDefault === window.location.pathname + window.location.search) return;
    router.replace(lastDefault, { scroll: false });
  }, [lastDefault, router]);

  // The sidebar toggle (UnifiedLogs.tsx's DataTableSideBarLayout toggle) folds the shell's menu
  // holding the facets away on wide screens; on phones the facets are in the drawer it opens.
  useEffect(() => {
    const menu = facetSlot?.closest<HTMLElement>(".shell-menu");
    if (!menu) return;
    if (facetsHidden) menu.setAttribute("data-ex-hidden", "");
    else menu.removeAttribute("data-ex-hidden");
    return () => menu.removeAttribute("data-ex-hidden");
  }, [facetSlot, facetsHidden]);
  const toggleFacets = () => {
    if (narrow) document.querySelector<HTMLButtonElement>(".tb-menu")?.click();
    else setFacetsHidden(!facetsHidden);
  };

  // The server answered: new rows for the URL. A URL this page did not write (back, forward, a
  // link) also brings its own state.
  useEffect(() => {
    const url = dataUrl(project, query);
    const echo = sent.current.indexOf(url);
    if (echo >= 0) sent.current = sent.current.slice(echo);
    else {
      sent.current = [url];
      setQ(query);
    }
  }, [query, project]);

  useEffect(() => {
    setRows(initialRows);
    setCursor(initialCursor);
    setTimeline(initialTimeline);
    setNow(serverNow);
    setPollFailed(false);
  }, [initialRows, initialCursor, initialTimeline, serverNow]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  /** Shows `next` at once and writes it to the URL once changes pause. */
  const update = useCallback(
    (next: ExploreQuery) => {
      setQ(next);
      qRef.current = next;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        // The latest state, the open request included.
        const now = qRef.current;
        sent.current = [...sent.current.slice(-(SENT_KEPT - 1)), dataUrl(project, now)];
        startTransition(() => router.replace(withView(exploreUrl(project, now), viewRef.current), { scroll: false }));
      }, URL_DEBOUNCE_MS);
    },
    [project, router],
  );

  /**
   * Opens (or closes, with undefined) a request in the panel: `?id=` changes in place (no new read
   * of the rows), so reload and shared links open the same request.
   */
  const openRequest = useCallback(
    (id: string | undefined) => {
      const next = { ...qRef.current, id };
      setQ(next);
      qRef.current = next;
      window.history.replaceState(window.history.state, "", withView(exploreUrl(project, next), viewRef.current));
    },
    [project],
  );

  // A ticked status code brings its level along while levels are ticked (the Level/Status rule,
  // explore-query.ts), whichever control added it.
  const setConds = useCallback((conds: Cond[]) => update({ ...q, conds: withCodeLevels(conds) }), [q, update]);
  const setRange = useCallback(
    (r: { range: ExploreRange; from?: string; to?: string }) => {
      // Picking a range or a window pauses Live (Supabase exits live on a date pick).
      setLive(false);
      update({ ...q, range: r.range, from: r.from, to: r.to });
    },
    [q, update],
  );

  // The shown rows are another query's until the server answers: fade them, as on a refetch.
  const stale = pending || dataUrl(project, q) !== dataUrl(project, query);
  const canLive = !q.to;
  const liveOn = live && canLive && !stale;

  const goLive = () => {
    setDimBefore(rows?.length ? Date.parse(rows[0].timestamp) : Date.now());
    setLive(true);
    if (isCustom(q)) update({ ...q, from: undefined, to: undefined });
  };
  const toggleLive = () => (liveOn ? setLive(false) : goLive());

  // Live: the newest page and the chart again every 10 s (not while the tab is hidden); rows not
  // seen yet go on top.
  const logPath = `/api/projects/${encodeURIComponent(project)}/requests${routeSearch(query)}`;
  const chartPath = `/api/projects/${encodeURIComponent(project)}/requests/timeline${routeSearch(query)}`;

  // The releases first seen in the window (the chart's markers), read again with the window, the
  // conditions and Refresh; none when they cannot be read.
  const releasesPath = `/api/projects/${encodeURIComponent(project)}/requests/releases${routeSearch(query)}`;
  const [releases, setReleases] = useState<ReleaseMarker[]>([]);
  useEffect(() => {
    const ctl = new AbortController();
    fetch(`${releasesPath}${releasesPath.includes("?") ? "&" : "?"}r=${refresh}`, { signal: ctl.signal, cache: "no-store", headers: { accept: "application/json" } })
      .then((res) => res.json())
      .then((body: { ok?: boolean; releases?: ReleaseMarker[] }) => setReleases(body.ok ? (body.releases ?? []) : []))
      .catch(() => {
        if (!ctl.signal.aborted) setReleases([]);
      });
    return () => ctl.abort();
  }, [releasesPath, refresh]);

  useEffect(() => {
    if (!liveOn) return;
    let inflight: AbortController | null = null;
    const tick = async () => {
      if (document.visibilityState !== "visible" || inflight) return;
      inflight = new AbortController();
      const opts = { signal: inflight.signal, cache: "no-store" as const, headers: { accept: "application/json" } };
      try {
        const [logRes, chartRes] = await Promise.all([fetch(logPath, opts), fetch(chartPath, opts)]);
        const log = logPoll(logRes.status, await logRes.json().catch(() => null));
        const chart = timelinePoll(chartRes.status, await chartRes.json().catch(() => null));
        if (log.kind === "expired") return window.location.assign(log.next);
        if (chart.kind === "timeline") setTimeline(chart.timeline);
        if (log.kind === "error") return setPollFailed(true);
        setPollFailed(false);
        setNow(Date.now());
        const cur = rowsRef.current;
        if (cur === null) {
          setRows(log.rows);
          setCursor(log.older);
          return;
        }
        const seen = new Set(cur.map(rowKey));
        const newest = cur.length ? Date.parse(cur[0].timestamp) : 0;
        const fresh = log.rows.filter((r, i) => !seen.has(rowKey(r, i)) && Date.parse(r.timestamp) >= newest);
        if (fresh.length) setRows([...fresh, ...cur]);
      } catch (err) {
        if ((err as Error).name !== "AbortError") setPollFailed(true);
      } finally {
        inflight = null;
      }
    };
    const id = window.setInterval(tick, LIVE_POLL_MS);
    return () => {
      window.clearInterval(id);
      inflight?.abort();
    };
  }, [liveOn, logPath, chartPath]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(project)}/requests${routeSearch(query, { cursor })}`, { cache: "no-store", headers: { accept: "application/json" } });
      const page = logPoll(res.status, await res.json().catch(() => null));
      if (page.kind === "expired") return window.location.assign(page.next);
      if (page.kind === "error") return setMoreFailed(true);
      setRows((cur) => {
        const seen = new Set((cur ?? []).map(rowKey));
        return [...(cur ?? []), ...page.rows.filter((r, i) => !seen.has(rowKey(r, i)))];
      });
      setCursor(page.older);
    } catch {
      setMoreFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, project, query]);

  // Multi-select (#1053): Shift-click and Shift+↑/↓ extend from the anchor, ⌘/Ctrl-click toggles.
  const keys = rows?.map(rowKey) ?? [];
  /** The moving end of the selection (the anchor is the fixed one), for Shift+↑/↓ outside the table. */
  const selEnd = useRef<string | null>(null);
  const onRow = (r: RequestRow, how: { shift: boolean; toggle: boolean }) => {
    const k = rowKey(r, keys.indexOf(r.id ?? ""));
    if (how.shift) {
      // Without an anchor (nothing clicked yet, or the selection was just cleared) the range starts here.
      if (!anchor.current) anchor.current = k;
      selEnd.current = k;
      setSelected(new Set(rangeKeys(keys, anchor.current, k)));
      return;
    }
    if (how.toggle) {
      setSelected((s) => {
        const next = new Set(s);
        if (next.has(k)) next.delete(k);
        else next.add(k);
        return next;
      });
      anchor.current = k;
      return;
    }
    anchor.current = k;
    setSelected(new Set());
    if (r.id) openRequest(r.id);
  };
  const onExtend = (from: RequestRow, to: RequestRow) => {
    // A fresh selection starts at the focused row, not at an anchor left from an earlier one.
    const a = selectedNow.current.size && anchor.current ? anchor.current : rowKey(from, 0);
    anchor.current = a;
    selEnd.current = rowKey(to, 0);
    setSelected(new Set(rangeKeys(keys, a, rowKey(to, 0))));
  };
  const onSelect = (r: RequestRow, on: boolean) => {
    const k = rowKey(r, 0);
    anchor.current = k;
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(k);
      else next.delete(k);
      return next;
    });
  };
  /** Empties the selection and forgets its anchor, so the next Shift-extend starts afresh. */
  const clearSelection = () => {
    anchor.current = null;
    selEnd.current = null;
    setSelected(new Set());
  };
  const selectedRows = (rows ?? []).filter((r, i) => selected.has(rowKey(r, i)));

  const filterApi = {
    conds: q.conds,
    setConds,
    setWindow: (from: string, to: string) => setRange({ range: q.range, from, to }),
  };
  const cellMenu = (r: RequestRow, col: ColumnId) => {
    if (col === "release" || col === "commit") {
      const v = (col === "release" ? r.release : r.commit)?.trim() ?? "";
      if (!v) return null;
      const label = col === "release" ? "Release" : "Commit";
      return <FieldMenu label={label} copy={v} actions={[...filterActions(filterApi, col, v), ...githubAction(githubUrlOf(repo, col, v))]} />;
    }
    const value =
      col === "status" ? String(r.status_code) : col === "path" ? r.path : col === "app" ? (r.app_id ?? "") : col === "env" ? r.environment : col === "method" ? r.method : col === "consumer" ? r.consumer_id || r.consumer_name : "";
    const field = col === "status" ? "status" : col === "path" ? "path" : col === "app" ? "app" : col === "env" ? "env" : col === "method" ? "method" : col === "consumer" ? "consumer" : null;
    if (!field || !value) return null;
    const shown = col === "app" ? (apps?.find((a) => a.id === value)?.name ?? value) : col === "consumer" ? r.consumer_name || value : col === "path" ? shownPath(r) : value;
    return <FieldMenu label={col === "env" ? "Environment" : col === "path" ? "Endpoint" : col[0].toUpperCase() + col.slice(1)} copy={value} shown={shown} actions={filterActions(filterApi, field, value)} />;
  };

  const openRow = q.id ? ((rows ?? []).find((r) => r.id === q.id) ?? null) : null;
  const move = (delta: number) => {
    if (!q.id || !rows) return;
    const next = neighborId(rows, q.id, delta);
    if (next) openRequest(next);
  };

  const reload = () => {
    setRefresh((n) => n + 1);
    startTransition(() => router.refresh());
  };

  // Keyboard shortcuts of the page; typing in a field keeps its keys.
  const chord = useRef(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === "j") {
          e.preventDefault();
          toggleLive();
        } else if (k === "u") {
          e.preventDefault();
          setPrefs(DEFAULT_PREFS);
        }
        return;
      }
      if (isTyping(e.target) || mod || e.altKey) return;
      if (e.key === "Escape") {
        if (document.querySelector(".org-pop, .ext-pop")) return;
        if (qRef.current.id) openRequest(undefined);
        else if (selected.size) clearSelection();
        return;
      }
      // Shift+↑/↓ outside the table (the selection drawer, the page) extend the selection from its
      // moving end, or from the open request, as they do inside the table.
      if (e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp") && !(e.target as HTMLElement).closest?.(".exl-grid") && keys.length) {
        const openKey = qRef.current.id ? keys.find((k, i) => rows?.[i]?.id === qRef.current.id) : undefined;
        const end = (selectedNow.current.size ? selEnd.current : null) ?? openKey ?? anchor.current;
        const at = end ? keys.indexOf(end) : -1;
        if (at < 0) return;
        e.preventDefault();
        const ni = Math.max(0, Math.min(keys.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
        const next = keys[ni];
        const a = selectedNow.current.size && anchor.current ? anchor.current : keys[at];
        anchor.current = a;
        selEnd.current = next;
        setSelected(new Set(rangeKeys(keys, a, next)));
        document.querySelector<HTMLElement>(`.exl-grid [data-index="${ni}"]`)?.scrollIntoView({ block: "nearest" });
        return;
      }
      // With a request open, ↑/↓ and k/j walk the rows (the table moves its own focus the same way),
      // unless a control used the key (the drawer's section nav: React and this listener share
      // `document`, so its stopPropagation cannot stop this one).
      if (qRef.current.id && !e.defaultPrevented && !(e.target as HTMLElement).closest?.(".exl-grid") && ["ArrowDown", "ArrowUp", "j", "k"].includes(e.key) && !e.shiftKey) {
        e.preventDefault();
        move(e.key === "ArrowDown" || e.key === "j" ? 1 : -1);
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        setShortcuts((o) => !o);
        return;
      }
      if ((e.key === "F" && e.shiftKey) || e.key === "/") {
        e.preventDefault();
        filterInput.current?.focus();
        return;
      }
      if (e.key === "R" && e.shiftKey) {
        e.preventDefault();
        if (!pending) reload();
        return;
      }
      if (e.key === "E" && e.shiftKey) {
        e.preventDefault();
        exportBtn.current?.click();
        return;
      }
      if (e.key === "f" && !e.shiftKey) {
        chord.current = Date.now();
        return;
      }
      if (e.key === "c" && !e.shiftKey && Date.now() - chord.current < CHORD_MS) {
        chord.current = 0;
        e.preventDefault();
        setConds([]);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const total = timeline ? (timeline.buckets ?? []).reduce((n, b) => n + b.requests, 0) : null;
  // The legend's levels count as the Level facet does, so a picked level keeps the others' counts.
  const levelCounts = useFieldCounts(project, q, "level", refresh);
  const legendLevels = Object.fromEntries(
    LEVELS.map((l) => [l, { count: levelCounts.state === "ok" ? (levelCounts.values.find((v) => v.value === l)?.count ?? 0) : null, state: levelState(q.conds, l) }]),
  ) as Record<(typeof LEVELS)[number], { count: number | null; state: "on" | "partial" | "off" }>;
  const facets = <FacetPanel project={project} query={q} onChange={setConds} onRange={setRange} refresh={refresh} />;
  const auto = autoHidden(rows ?? []);

  return (
    <AppNamesProvider apps={apps}>
      <GitHubRepoProvider url={repositoryUrl}>
      {facetSlot ? createPortal(facets, facetSlot) : null}
      {actionSlot && q.conds.length
        ? createPortal(
            <Tip label="Clear all filters" keys={["F", "then", "C"]}>
              <button type="button" className="exf-reset" aria-keyshortcuts="F C" onClick={() => setConds([])}>
                Reset
              </button>
            </Tip>,
            actionSlot,
          )
        : null}
      <div className="exr">
        <div className="exr-main">
          {notice}
          {/* The title row (Figma 5.1 Final · Explore): the page's name and what the range holds, then
              the page's actions: Refresh, Columns, Export, the shortcuts and Live. */}
          <div className="exr-head">
            <h1 className="exr-title">
              <ViewTitle
                surface={viewSurface}
                views={views}
                userId={userId}
                admin={admin}
                current={currentView}
                onCurrent={setCurrentView}
                onSaveNew={() => setSaveOpen(true)}
              />
            </h1>
            <div className="exr-head__end" ref={toolsEnd} role="toolbar" aria-label="Explore actions">
              <SaveView
                surface={viewSurface}
                open={saveOpen}
                onOpen={setSaveOpen}
                onSaved={(id) => {
                  setSaveOpen(false);
                  setCurrentView(id);
                  // Through the router (not history), so the server's read of the views sees the new one too.
                  startTransition(() => router.replace(withView(exploreUrl(project, qRef.current), id), { scroll: false }));
                }}
              />
              <span className="exr-divider" aria-hidden="true" />
              <Tip label="Refresh logs" keys={["⇧", "R"]}>
                <button
                  type="button"
                  className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon"
                  aria-label="Refresh logs"
                  aria-keyshortcuts="Shift+R"
                  disabled={pending}
                  onClick={reload}
                >
                  {pending ? (
                    <span className="ex-tbtn__spin">
                      <Icon name="loader" />
                    </span>
                  ) : (
                    <Icon name="refresh" />
                  )}
                </button>
              </Tip>
              <ColumnsMenu prefs={prefs} auto={auto} onPrefs={setPrefs} />
              <ExportMenu project={project} query={q} rangeLabel={rangeText(q, tz)} triggerRef={exportBtn} />
              <Tip label="Keyboard shortcuts" keys={["?"]}>
                <button type="button" className="exr-keys" aria-label="Keyboard shortcuts" aria-keyshortcuts="?" aria-expanded={shortcuts} onClick={() => setShortcuts((o) => !o)}>
                  ?
                </button>
              </Tip>
              <Shortcuts open={shortcuts} onClose={() => setShortcuts(false)} anchor={toolsEnd} />
              <Tip label={liveOn ? "Pause live mode" : "Start live mode"} keys={["⌘", "J"]}>
                <button type="button" className={`exr-live${liveOn ? " is-on" : ""}`} aria-label="Live" aria-pressed={liveOn} aria-keyshortcuts="Meta+J" onClick={toggleLive}>
                  <span className="exr-live__dot" aria-hidden="true" />
                  {liveOn ? "Live" : "Paused"}
                </button>
              </Tip>
            </div>
          </div>
          {/* The filter row (Figma 219:6911): the sidebar toggle, a hairline, then the page
              filters (app, environment, time range) and the filter box (Figma 3.31 Filter bar). */}
          <div className="exr-tools" role="toolbar" aria-label="Explore">
            <div className="exr-side">
              <Tip label={narrow ? "Show filters" : facetsHidden ? "Show filters" : "Hide filters"}>
                <button
                  type="button"
                  className="exr-sidebtn"
                  aria-label={narrow ? "Show filters" : facetsHidden ? "Show filters" : "Hide filters"}
                  aria-expanded={narrow ? false : !facetsHidden}
                  aria-controls={FACETS_SLOT_ID}
                  onClick={toggleFacets}
                >
                  <Icon name={!narrow && facetsHidden ? "panelOpen" : "panelClose"} />
                  {narrow && q.conds.length ? <span className="exr-sidebtn__n">{q.conds.length}</span> : null}
                </button>
              </Tip>
            </div>
            <span className="exr-divider" aria-hidden="true" />
            <PageFilters>
              <ScopeSelect project={project} query={q} field="app" onChange={setConds} refresh={refresh} />
              <ScopeSelect project={project} query={q} field="env" onChange={setConds} refresh={refresh} environments={environments} />
              <TimeRangeFilter query={q} onRange={setRange} />
            </PageFilters>
            <div className="exr-filter">
              <PillBar project={project} query={q} conds={q.conds} onChange={setConds} onRange={setRange} inputRef={filterInput} />
            </div>
          </div>
          {pollFailed && rows !== null && rows.length > 0 ? (
            <p className="exr-banner" role="status">
              Couldn’t refresh. These are the last rows we read.{" "}
              <button type="button" className="exf-link" onClick={reload}>
                Retry
              </button>
            </p>
          ) : null}
          <div className={`exr-data${stale ? " is-stale" : ""}`} aria-busy={stale || undefined}>
            <StatusChart
              timeline={timeline}
              shown={shownClasses(q.conds)}
              onRange={(from, to) => setRange({ range: q.range, from, to })}
              levels={legendLevels}
              onLevel={(l) => setConds(toggleLevel(q.conds, l))}
              summary={exploreSummary(timeline ? timelineTotals(timeline) : null)}
              releases={releases}
              github={repo !== null}
              releaseUrl={(v) => githubUrlOf(repo, "release", v)}
              onRelease={(v) => setConds(onlyValue(q.conds, "release", v))}
            />
            {rows === null && !stale ? (
              <Notice tone="error" className="ex-notice">
                <p>
                  We couldn’t load requests just now.{" "}
                  <button type="button" className="exf-link" onClick={reload}>
                    Retry
                  </button>
                </p>
              </Notice>
            ) : rows !== null && rows.length === 0 && !stale ? (
              <div className="exr-empty" role="status">
                {query.conds.length ? (
                  <>
                    <p className="exr-empty__title">No requests match these filters</p>
                    <p>In {rangeSentence(query, tz)}.</p>
                    <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" onClick={() => setConds([])}>
                      Clear filters
                    </button>
                  </>
                ) : (
                  <>
                    <p className="exr-empty__title">No requests in {rangeSentence(query, tz)}</p>
                    <p>Once your app reports requests through the SDK, they show up here within seconds.</p>
                  </>
                )}
              </div>
            ) : (
              <LogTable
                rows={rows === null || (stale && rows.length === 0) ? null : rows}
                prefs={prefs}
                now={now}
                dimBefore={liveOn ? dimBefore : null}
                total={total}
                hasMore={Boolean(cursor)}
                loadingMore={loadingMore}
                moreFailed={moreFailed}
                onLoadMore={loadMore}
                onOpen={onRow}
                rowHref={(r) => (r.id ? requestPageUrl(project, r.id) : null)}
                openId={q.id ?? null}
                selected={selected}
                onSelect={onSelect}
                onExtend={onExtend}
                cellMenu={cellMenu}
              />
            )}
          </div>
        </div>
      </div>
      {selectedRows.length >= 2 ? (
        <RequestDrawer label="Selected requests" onClose={clearSelection}>
          <SelectionPanel
            rows={selectedRows}
            onClear={clearSelection}
            onOpen={(r) => {
              clearSelection();
              if (r.id) openRequest(r.id);
            }}
            fileName={(ext) => exportFileName(project, isCustom(q) ? rangeText(q, tz) : q.range, Date.now(), ext)}
          />
        </RequestDrawer>
      ) : q.id ? (
        <RequestDrawer label="Request details" onClose={() => openRequest(undefined)}>
          <RequestPanel
            key={q.id}
            project={project}
            id={q.id}
            row={openRow}
            inList={openRow !== null || rows === null}
            api={filterApi}
            onClose={() => openRequest(undefined)}
            onMove={move}
            canPrev={Boolean(rows && openRow && rows[0]?.id !== q.id)}
            canNext={Boolean(rows && openRow && rows[rows.length - 1]?.id !== q.id)}
            onShowInList={(at) => {
              // Ten minutes around it, without the filters that may leave it out.
              const w = windowAround(at, 5);
              if (!w) return;
              setLive(false);
              update({ ...q, ...w, conds: [] });
            }}
          />
        </RequestDrawer>
      ) : null}
      </GitHubRepoProvider>
    </AppNamesProvider>
  );
}


/** The selected rows listed in the panel; more are counted, not listed. */
const SELECTION_LIST = 50;

/**
 * Two or more rows selected: what they add up to (time span, status split, methods, latency,
 * bytes, distinct paths), the rows themselves (a click opens one), then Copy as JSON, Export and
 * Clear. Shift+↑/↓ keep extending the selection while the panel has focus.
 */
function SelectionPanel({
  rows,
  onClear,
  onOpen,
  fileName,
}: {
  rows: RequestRow[];
  onClear: () => void;
  onOpen: (r: RequestRow) => void;
  fileName: (ext: "csv" | "json") => string;
}) {
  const tz = useTimeZone();
  const times = rows.map((r) => Date.parse(r.timestamp)).filter((t) => !Number.isNaN(t));
  const first = Math.min(...times);
  const last = Math.max(...times);
  const classes = (["2xx", "3xx", "4xx", "5xx"] as const).map((c) => [c, rows.filter((r) => statusClass(r.status_code) === c).length] as const).filter(([, n]) => n);
  const methods = [...rows.reduce((m, r) => m.set(r.method.toUpperCase(), (m.get(r.method.toUpperCase()) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
  const lat = rows.map((r) => r.response_time_ms).sort((a, b) => a - b);
  const median = lat[Math.floor((lat.length - 1) / 2)] ?? 0;
  const slowest = lat[lat.length - 1] ?? 0;
  const sent = rows.reduce((n, r) => n + (r.request_size ?? 0), 0);
  const received = rows.reduce((n, r) => n + (r.response_size ?? 0), 0);
  const paths = new Set(rows.map((r) => r.path)).size;
  // Times read as the clock when the selection stays within a day (Figma 64:3265), with the span.
  const oneDay = times.length > 0 && stampText(first, tz).slice(0, 9) === stampText(last, tz).slice(0, 9);
  const when = (t: number) => (oneDay ? stampText(t, tz).slice(-8) : stampText(t, tz));
  const spanSecs = Math.round((last - first) / 1000);
  const spanText = spanSecs < 60 ? `${spanSecs} s` : spanSecs < 3600 ? `${Math.round(spanSecs / 60)} min` : `${Math.round(spanSecs / 360) / 10} h`;

  return (
    <section className="exd exd-sel" aria-label="Selected requests">
      <header className="exd-head">
        <h2 className="exd-title">{rows.length} requests selected</h2>
        <div className="exd-actions">
          <Tip label={`Copy the ${rows.length} requests as JSON`}>
            <CopyAction className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn exd-act" icon="link" label="Copy" ariaLabel={`Copy ${rows.length} requests as JSON`} text={() => toJson(rows)} />
          </Tip>
          <Tip label={`Download the ${rows.length} requests as CSV`}>
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn exd-act" onClick={() => download(toCsv(rows), fileName("csv"), "text/csv")}>
              <Icon name="download" />
              CSV
            </button>
          </Tip>
          <Tip label={`Download the ${rows.length} requests as JSON`}>
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn exd-act" onClick={() => download(toJson(rows), fileName("json"), "application/json")}>
              <Icon name="download" />
              JSON
            </button>
          </Tip>
          <Tip label="Clear selection" keys={["Esc"]}>
            <button type="button" className="ah-x" aria-label="Clear selection" aria-keyshortcuts="Escape" onClick={onClear}>
              <Icon name="x" />
            </button>
          </Tip>
        </div>
      </header>
      <div className="exd-sel__body">
        <dl className="exd-sel__stats">
          <div>
            <dt>Time span</dt>
            <dd>{times.length ? `${when(first)} – ${when(last)} (${spanText})` : "–"}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{classes.map(([c, n]) => `${c} ${n}`).join(" · ")}</dd>
          </div>
          <div>
            <dt>Methods</dt>
            <dd>{methods.map(([m, n]) => `${m} ${n}`).join(" · ")}</dd>
          </div>
          <div>
            <dt>Latency</dt>
            <dd>
              median {formatLatency(median)} · slowest <span className={`exl-lat--${latencyTone(slowest)}`}>{formatLatency(slowest)}</span>
            </dd>
          </div>
          <div>
            <dt>Sent · received</dt>
            <dd>
              {formatBytes(sent)} · {formatBytes(received)}
            </dd>
          </div>
          <div>
            <dt>Paths</dt>
            <dd>{paths} distinct</dd>
          </div>
        </dl>
        <ul className="exd-sel__list" aria-label="Selected requests">
          {rows.slice(0, SELECTION_LIST).map((r, i) => (
            <li key={rowKey(r, i)}>
              <button type="button" onClick={() => onOpen(r)} disabled={!r.id} aria-label={r.id ? `Open ${r.method.toUpperCase()} ${shownPath(r)}, ${r.status_code}` : undefined}>
                <span className="exd-sel__t">{when(Date.parse(r.timestamp))}</span>
                <span className={`ah-badge ah-badge--mono exl-status ah-badge--${statusClass(r.status_code)}`}>{r.status_code}</span>
                <span className="exd-sel__m">{r.method.toUpperCase()}</span>
                <span className="exd-sel__p">
                  <bdi>{shownPath(r)}</bdi>
                </span>
              </button>
            </li>
          ))}
          {rows.length > SELECTION_LIST ? <li className="exd-sel__more">and {rows.length - SELECTION_LIST} more</li> : null}
        </ul>
      </div>
      <footer className="exd-foot">
        <span className="exd-keys">Shift ↑ ↓ or Shift-click to extend · ⌘-click to add one · Esc to clear</span>
      </footer>
    </section>
  );
}
