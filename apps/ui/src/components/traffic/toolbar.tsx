"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import type { EndpointTraffic, NamedApp, SavedView } from "@/lib/identity";
import { LIVE_INTERVAL_MS, type TrafficState } from "@/lib/traffic";
import { Icon } from "../icons";
import { Tip } from "../explore/tip";
import { PageFilters } from "../explore/page-filters";
import { Shortcuts } from "../explore/shortcuts";
import { TrafficColumnsMenu } from "./columns";
import { TrafficExport } from "./export";
import { TrafficScopeSelect } from "./scope-select";
import { TrafficSaveView, TrafficViewTitle } from "./views";
import { TrafficFilterBar } from "./filter-bar";
import { TrafficTimeFilter } from "./time-range";
import "../explore/explore.css";

const SIDE_KEY = "apilens.traffic.facets.hidden";
/** At and under this width the shell's menu is a drawer (Explore's DRAWER_AT). */
const NARROW = "(max-width: 860px)";

/** The counted values, then the known ones without a request in the range (at 0), so those can be picked too. */
const withQuiet = (counts: { value: string; label: string; count: number }[] | null, known: readonly string[]) =>
  counts && [...counts, ...known.filter((v) => !counts.some((c) => c.value === v)).map((value) => ({ value, label: "", count: 0 }))];

/** Traffic's keys, in Explore's popover (Shortcuts). */
const KEYS: [string, string[]][] = [
  ["Focus the filter bar", ["Shift F or /"]],
  ["Pause or resume Live", ["⌘ J"]],
  ["Reset columns", ["⌘ U"]],
  ["Refresh", ["Shift R"]],
  ["Export", ["Shift E"]],
  ["Show these shortcuts", ["?"]],
];

/**
 * Traffic's header, Explore's two rows (explore-app.tsx), so the two pages read as one product and
 * the chart under them sits exactly where Explore's does. The title row: the page's name, then
 * Refresh (⇧R), Columns (the endpoints table's, ⌘U), Export (⇧E), the shortcuts (?) and Live (⌘J,
 * reads the page again every 30 s while the tab is visible). The filter row: the sidebar toggle,
 * a hairline, the page filters (app, environment, time range), then the filter box (method, endpoint,
 * consumer, status, metrics; TrafficFilterBar).
 */
export function TrafficToolbar({
  project,
  query: q,
  environments,
  apps,
  methods,
  paths,
  consumers = [],
  statuses = [],
  envCounts = null,
  appCounts = null,
  views = null,
  userId = "",
  admin = false,
  endpoints = [],
  rangeLabel,
}: {
  project: string;
  query: TrafficState;
  environments: readonly string[];
  apps: NamedApp[] | null;
  methods: { value: string; label: string; count?: number }[];
  paths: { value: string; label: string; count?: number }[];
  consumers?: { value: string; label: string; count?: number }[];
  statuses?: { value: string; label: string; count?: number }[];
  /** Requests per environment and per app, for the App and Environment page filters. */
  envCounts?: { value: string; label: string; count: number }[] | null;
  appCounts?: { value: string; label: string; count: number }[] | null;
  /** Traffic's saved views (null when unread), the signed-in user, and whether they are a project admin. */
  views?: SavedView[] | null;
  userId?: string;
  admin?: boolean;
  /** The endpoints the table lists under the filters, in its order: what Export writes. */
  endpoints?: readonly EndpointTraffic[];
  /** The range in words ("last 24 hours"), for Export's menu and file name. */
  rangeLabel: string;
}) {
  const router = useRouter();
  // A picked window is a fixed past span: Live has nothing new to show there, so it starts paused.
  const [live, setLive] = useState(!(q.from && q.to));
  // Picking a window on the chart (a client navigation, this toolbar stays mounted) pauses Live;
  // leaving the window doesn't turn it back on by itself.
  const picked = Boolean(q.from && q.to);
  useEffect(() => {
    if (picked) setLive(false);
  }, [picked]);
  const [pending, startTransition] = useTransition();
  const toolsEnd = useRef<HTMLDivElement>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const refresh = () => startTransition(() => router.refresh());

  useEffect(() => {
    if (!live) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") startTransition(() => router.refresh());
    }, LIVE_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [live, router]);

  // ⌘J toggles Live and ⇧R refreshes, as in Explore; not while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setLive((l) => !l);
      } else if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === "R") {
        e.preventDefault();
        startTransition(() => router.refresh());
      } else if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setShortcuts((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);

  // The sidebar toggle, Explore's: folds the shell's menu (the filters) away on wide screens,
  // remembered in this browser; where the menu is a drawer, it opens the drawer.
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    try {
      setHidden(window.localStorage.getItem(SIDE_KEY) === "1");
    } catch {}
  }, []);
  useEffect(() => {
    const menu = document.querySelector<HTMLElement>(".shell-menu");
    if (!menu) return;
    if (hidden) menu.setAttribute("data-ex-hidden", "");
    else menu.removeAttribute("data-ex-hidden");
    return () => menu.removeAttribute("data-ex-hidden");
  }, [hidden]);
  const toggleSide = () => {
    if (window.matchMedia(NARROW).matches) {
      document.querySelector<HTMLButtonElement>(".tb-menu")?.click();
      return;
    }
    const next = !hidden;
    setHidden(next);
    try {
      window.localStorage.setItem(SIDE_KEY, next ? "1" : "0");
    } catch {}
  };

  // While a refresh is in flight the data under the toolbar dims, as Explore's (.exr-data.is-stale).
  useEffect(() => {
    const page = document.querySelector<HTMLElement>(".page.tr");
    if (!page) return;
    if (pending) page.setAttribute("data-pending", "");
    else page.removeAttribute("data-pending");
  }, [pending]);

  return (
    <div className="tr-head">
      <div className="exr-head">
        <h1 className="exr-title">
          <TrafficViewTitle project={project} query={q} views={views} userId={userId} admin={admin} onSaveNew={() => setSaveOpen(true)} />
        </h1>
        <div className="exr-head__end" ref={toolsEnd} role="toolbar" aria-label="Traffic actions">
          <TrafficSaveView project={project} query={q} open={saveOpen} onOpen={setSaveOpen} />
          <span className="exr-divider" aria-hidden="true" />
          <Tip label="Refresh" keys={["⇧", "R"]}>
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon" aria-label="Refresh" aria-keyshortcuts="Shift+R" disabled={pending} onClick={refresh}>
              {pending ? (
                <span className="ex-tbtn__spin">
                  <Icon name="loader" />
                </span>
              ) : (
                <Icon name="refresh" />
              )}
            </button>
          </Tip>
          <TrafficColumnsMenu />
          <TrafficExport project={project} endpoints={endpoints} apps={apps} range={rangeLabel} />
          <Tip label="Keyboard shortcuts" keys={["?"]}>
            <button type="button" className="exr-keys" aria-label="Keyboard shortcuts" aria-keyshortcuts="?" aria-expanded={shortcuts} onClick={() => setShortcuts((o) => !o)}>
              ?
            </button>
          </Tip>
          <Shortcuts open={shortcuts} onClose={() => setShortcuts(false)} anchor={toolsEnd} keys={KEYS} />
          <Tip label={live ? "Pause live mode" : "Start live mode (every 30 s)"} keys={["⌘", "J"]}>
            <button type="button" className={`exr-live${live ? " is-on" : ""}`} aria-label="Live" aria-pressed={live} aria-keyshortcuts="Meta+J" onClick={() => setLive((l) => !l)}>
              <span className="exr-live__dot" aria-hidden="true" />
              {live ? "Live" : "Paused"}
            </button>
          </Tip>
        </div>
      </div>
      <div className="exr-tools" role="toolbar" aria-label="Traffic">
        <div className="exr-side">
          <Tip label={hidden ? "Show filters" : "Hide filters"}>
            <button type="button" className="exr-sidebtn" aria-label={hidden ? "Show filters" : "Hide filters"} aria-expanded={!hidden} onClick={toggleSide}>
              <Icon name={hidden ? "panelOpen" : "panelClose"} />
            </button>
          </Tip>
        </div>
        <span className="exr-divider" aria-hidden="true" />
        <PageFilters>
          {apps && apps.length > 0 ? <TrafficScopeSelect project={project} query={q} field="app" values={withQuiet(appCounts, apps.map((a) => a.id.toLowerCase()))} apps={apps} /> : null}
          <TrafficScopeSelect project={project} query={q} field="env" values={withQuiet(envCounts, environments)} apps={apps} />
          <TrafficTimeFilter project={project} query={q} />
        </PageFilters>
        <div className="exr-filter tr-tools__scope">
          <TrafficFilterBar project={project} query={q} methods={methods} paths={paths} consumers={consumers} statuses={statuses} />
        </div>
      </div>
    </div>
  );
}
