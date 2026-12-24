"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { sidebarHref } from "@/lib/nav-scope";
import { type NavArea, type NavLeaf, type ViewData, areaOf, navTree } from "@/lib/nav-sections";
import { ORG_NAV, type OrgNavItem, orgHref, orgNavActive } from "@/lib/routes";
import type { ContextOrg, ContextProject } from "@/lib/scope";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { RailIcon, type RailIconName, isRailIcon } from "./rail-icons";

/** Supabase's sidebar behaviours: always open, icons only, or icons that open while hovered. */
export type RailMode = "expanded" | "collapsed" | "hover";

const MODES: { value: RailMode; label: string }[] = [
  { value: "expanded", label: "Expanded" },
  { value: "collapsed", label: "Collapsed" },
  { value: "hover", label: "Expand on hover" },
];

const KEY = "apilens.sidebar.mode";

/**
 * The remembered mode, and a setter that remembers. Until the user picks one: expand on hover, or
 * `fallback` for a page that needs its labels (Connect an app shows where Project settings is).
 */
export function useRailMode(fallback: RailMode = "hover"): [RailMode, (m: RailMode) => void] {
  const [mode, setMode] = useState<RailMode>(fallback);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(KEY);
      if (saved === "expanded" || saved === "collapsed" || saved === "hover") setMode(saved);
    } catch {}
  }, []);
  const set = (m: RailMode) => {
    setMode(m);
    try {
      localStorage.setItem(KEY, m);
    } catch {}
  };
  return [mode, set];
}

/** The org rail's icon for each item. */
const ORG_ICONS: Record<OrgNavItem, RailIconName> = { projects: "boxes", team: "users", settings: "settings" };

/**
 * The left sidebar (Figma 3.30 Sidebar). In project scope it is one list from navTree: plain rows
 * for pages without sub-pages, then areas (API, Logs, Traces) that open to list their pages, one at
 * a time; the area holding the current page opens by itself. Access, Project settings and the
 * sidebar control sit at the foot. Page links keep the current `range` and `env` (#992). In
 * organization and account scope (no `project`): Projects, Team and Organization settings, with
 * `orgSection` naming the one on. Labels and pages show when expanded, while hovered in "Expand on
 * hover", and in the phone drawer; collapsed, an area is its icon and links to its page.
 */
export function Rail({
  project,
  org,
  view,
  orgSection = null,
  data,
  mode,
  chosen = mode,
  onMode,
  drawer,
}: {
  project?: ContextProject;
  org?: ContextOrg;
  view: string;
  orgSection?: string | null;
  /** What the project has, for the views offered only once their data exists (viewOffered). */
  data: ViewData;
  mode: RailMode;
  /** The mode the user picked, ticked in the sidebar control; `mode` is what shows (a section menu folds an expanded sidebar). */
  chosen?: RailMode;
  onMode: (m: RailMode) => void;
  drawer: boolean;
}) {
  const search = useSearchParams();
  const [control, setControl] = useState(false);
  const controlRef = useRef<HTMLButtonElement>(null);
  const tips = mode !== "expanded" && !drawer;

  const link = (key: string, href: string, on: boolean, label: string, icon: RailIconName) => {
    return (
      <Link key={key} href={href} className={`rl-item${on ? " on" : ""}`} aria-current={on ? "page" : undefined} data-tip={tips && mode === "collapsed" ? label : undefined}>
        <span className="rl-ic">
          <RailIcon name={icon} />
        </span>
        <span className="rl-lb">{label}</span>
      </Link>
    );
  };

  const tree = project ? navTree(data, view) : null;
  const current = tree ? areaOf(tree, view) : null;
  // One area open at a time: the one holding the page, until the user opens another (or closes it).
  const [open, setOpen] = useState<string | null>(current);
  useEffect(() => setOpen(current), [current]);
  const iconOf = (name: string): RailIconName => (isRailIcon(name) ? name : "explore");
  const leaf = (p: ContextProject, e: NavLeaf) => link(e.slug, sidebarHref(p.slug, e.slug, search), view === e.slug, e.label, iconOf(e.icon));
  const area = (p: ContextProject, a: NavArea) => {
    const holds = current === a.id;
    // Collapsed for good (no hover): the area is its icon, a link to its page (the open one or the first).
    if (mode === "collapsed" && !drawer) return link(a.id, sidebarHref(p.slug, holds ? view : a.pages[0].slug, search), holds, a.label, iconOf(a.icon));
    const isOpen = open === a.id;
    return (
      <div key={a.id} className="rl-areawrap">
        <button type="button" className={`rl-item rl-area${isOpen ? " is-open" : ""}${holds ? " has-current" : ""}`} aria-expanded={isOpen} aria-controls={`rl-pages-${a.id}`} onClick={() => setOpen(isOpen ? null : a.id)}>
          <span className="rl-ic">
            <RailIcon name={iconOf(a.icon)} />
          </span>
          <span className="rl-lb">{a.label}</span>
          <span className="rl-chev" aria-hidden="true">
            <RailIcon name="chevron" className="rl-chev-svg" />
          </span>
        </button>
        {isOpen ? (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring a legend and borders; the area button already names the group.
          <div id={`rl-pages-${a.id}`} className="rl-pages" role="group" aria-label={a.label}>
            {a.pages.map((pg) => {
              const on = pg.slug === view;
              return (
                <Link key={pg.slug} href={sidebarHref(p.slug, pg.slug, search)} className={`rl-page${on ? " on" : ""}`} aria-current={on ? "page" : undefined}>
                  {pg.label}
                </Link>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  };

  const orgOn = orgSection === null ? null : orgNavActive(orgSection);

  return (
    <aside className={`rl rl--${drawer ? "drawer" : mode}`} aria-label="Sidebar">
      <div className="rl-panel">
        <nav className="rl-nav" aria-label="Pages">
          {project && tree ? (
            <div className="rl-group">{tree.main.map((e) => (e.kind === "area" ? area(project, e) : leaf(project, e)))}</div>
          ) : org ? (
            <div className="rl-group">{ORG_NAV.map((n) => link(n.item, orgHref(org.slug, n.section), orgOn === n.item, n.label, ORG_ICONS[n.item]))}</div>
          ) : null}
        </nav>
        <div className="rl-foot">
          {project && tree ? tree.foot.map((e) => leaf(project, e)) : null}
          {drawer ? null : (
            <button ref={controlRef} type="button" className={`rl-item rl-control${control ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={control} aria-label="Sidebar control" data-tip={tips && mode === "collapsed" && !control ? "Sidebar control" : undefined} onClick={() => setControl((c) => !c)}>
              <span className="rl-ic">
                <RailIcon name="panel" />
              </span>
              <span className="rl-lb">Sidebar</span>
            </button>
          )}
            <PopMenu open={control} onClose={() => setControl(false)} triggerRef={controlRef} label="Sidebar control" align="side-up">
              <p className="menu-label">Sidebar control</p>
              {MODES.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={chosen === m.value}
                  className="cp-sitem"
                  onClick={() => {
                    onMode(m.value);
                    setControl(false);
                  }}
                >
                  <span className="lb">{m.label}</span>
                  {chosen === m.value ? (
                    <span className="sl">
                      <Icon name="check" />
                    </span>
                  ) : null}
                </button>
              ))}
            </PopMenu>
        </div>
      </div>
    </aside>
  );
}
