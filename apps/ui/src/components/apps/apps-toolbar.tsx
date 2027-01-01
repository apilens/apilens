"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { type AppsQuery, appsHref } from "@/lib/apps-list";
import { compactCount } from "@/lib/explore-query";
import { connectPath } from "@/lib/landing";
import { LIVE_INTERVAL_MS } from "@/lib/traffic";
import { Icon } from "../icons";
import { PageFilterButton, PageFilters } from "../explore/page-filters";
import { Shortcuts } from "../explore/shortcuts";
import { Tip } from "../explore/tip";
import { PopMenu } from "../pop-menu";
import "../explore/explore.css";

const SIDE_KEY = "apilens.apps.facets.hidden";
/** At and under this width the shell's menu is a drawer (Explore's DRAWER_AT). */
const NARROW = "(max-width: 860px)";

const KEYS: [string, string[]][] = [
  ["Focus the search", ["/"]],
  ["Pause or resume Live", ["⌘ J"]],
  ["Refresh", ["Shift R"]],
  ["Show these shortcuts", ["?"]],
];

/**
 * The Apps list's header, Explore's two rows (as Traffic's). The title row: the page's name, then
 * Refresh (⇧R), the shortcuts (?), Live (⌘J, reads the page again every 30 s while the tab is
 * visible) and Connect an app. The filter row: the sidebar toggle, the Environment page filter and
 * a search over app names (`?q=`, as you type).
 */
export function AppsToolbar({ project, query: q, environments }: { project: string; query: AppsQuery; environments: [string, number][] | null }) {
  const router = useRouter();
  const [live, setLive] = useState(true);
  const [pending, startTransition] = useTransition();
  const toolsEnd = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [text, setText] = useState(q.q);
  const refresh = () => startTransition(() => router.refresh());

  useEffect(() => {
    if (!live) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") startTransition(() => router.refresh());
    }, LIVE_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [live, router]);

  // The search follows the typing (250 ms after the last key), keeping the other filters.
  useEffect(() => {
    if (text.trim() === q.q) return;
    const id = window.setTimeout(() => router.replace(appsHref(project, { ...q, q: text.trim() }), { scroll: false }), 250);
    return () => window.clearTimeout(id);
  }, [text, q, project, router]);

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
      } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        search.current?.focus();
      } else if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setShortcuts((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);

  // Explore's sidebar toggle: folds the facets away on wide screens (remembered in this browser);
  // where the menu is a drawer, it opens the drawer.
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

  useEffect(() => {
    const page = document.querySelector<HTMLElement>(".page.tr");
    if (!page) return;
    if (pending) page.setAttribute("data-pending", "");
    else page.removeAttribute("data-pending");
  }, [pending]);

  return (
    <div className="tr-head">
      <div className="exr-head">
        <h1 className="exr-title">Apps</h1>
        <div className="exr-head__end" ref={toolsEnd} role="toolbar" aria-label="Apps actions">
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
          <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" href={connectPath(project)}>
            <Icon name="plus" />
            Connect an app
          </Link>
        </div>
      </div>
      <div className="exr-tools" role="toolbar" aria-label="Apps">
        <div className="exr-side">
          <Tip label={hidden ? "Show filters" : "Hide filters"}>
            <button type="button" className="exr-sidebtn" aria-label={hidden ? "Show filters" : "Hide filters"} aria-expanded={!hidden} onClick={toggleSide}>
              <Icon name={hidden ? "panelOpen" : "panelClose"} />
            </button>
          </Tip>
        </div>
        <span className="exr-divider" aria-hidden="true" />
        <PageFilters>
          <EnvSelect project={project} query={q} values={environments} />
        </PageFilters>
        <div className="exr-filter tr-tools__scope">
          <label className="ah-search ap-search">
            <Icon name="explore" />
            <input
              ref={search}
              type="search"
              aria-label="Search apps"
              placeholder="Search apps by name…"
              value={text}
              autoComplete="off"
              onChange={(e) => setText(e.target.value)}
            />
          </label>
        </div>
      </div>
    </div>
  );
}

/** The Environment page filter (Traffic's look): every environment an app reported from, with its apps. */
function EnvSelect({ project, query: q, values }: { project: string; query: AppsQuery; values: [string, number][] | null }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const picked = q.env;
  const all = values ?? [];
  const list = picked && !all.some(([v]) => v === picked) ? [[picked, 0] as [string, number], ...all] : all;
  return (
    <>
      <PageFilterButton ref={trigger} icon="layers" name="Environment" text={picked || "All environments"} picked={Boolean(picked)} open={open} onClick={() => setOpen((o) => !o)} />
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="Environments" role="dialog" width={260} className="exv exs">
        <p className="exv-label">Environments</p>
        {values === null ? (
          <p className="exv-note">Couldn’t load the counts.</p>
        ) : list.length === 0 ? (
          <p className="exv-note">No app has reported an environment yet.</p>
        ) : (
          <ul className="exs-list" aria-label="Environments">
            {list.map(([env, count]) => {
              const on = env === picked;
              return (
                <li key={env} className="exs-item">
                  <Link className="exs-pick" href={appsHref(project, { ...q, env: on ? "" : env })} scroll={false} prefetch={false} aria-current={on ? "true" : undefined} onClick={() => setOpen(false)}>
                    <span className={`tr-scope-tick${on ? " is-on" : ""}`} aria-hidden="true">
                      {on ? <Icon name="check" /> : null}
                    </span>
                    <span className="exs-name" title={env}>
                      {env}
                    </span>
                    <span className="exs-count" title={`${count} apps`}>
                      {compactCount(count)}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {picked ? (
          <>
            <hr />
            <Link className="cp-sitem exv-item" href={appsHref(project, { ...q, env: "" })} scroll={false} prefetch={false} onClick={() => setOpen(false)}>
              <Icon name="x" />
              <span className="exv-item__name">Show all environments</span>
            </Link>
          </>
        ) : null}
      </PopMenu>
    </>
  );
}
