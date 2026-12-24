"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { PROJECT_SETTINGS, VIEWS } from "@/lib/data";
import { sidebarHref } from "@/lib/nav-scope";
import { type ViewData, viewOffered } from "@/lib/nav-sections";
import { ORG_NAV, type OrgNavItem, orgHref, orgNavActive } from "@/lib/routes";
import type { ContextOrg, ContextProject } from "@/lib/scope";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { RailIcon, type RailIconName } from "./rail-icons";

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
 * The left rail, Supabase style. In project scope: one icon per page in groups split by a rule
 * (monitor, catalog, configure); the page links keep the current `range` and `env` (#992), so the
 * scope travels. In organization
 * and account scope (no `project`): the organization's pages, Projects, Team and Organization
 * settings, with `orgSection` (the org page's section; null in account scope) naming the one on.
 * The sidebar control sits at the foot. Labels show when expanded, while hovered in "Expand on
 * hover", and always in the mobile drawer.
 */
export function Rail({
  project,
  org,
  view,
  orgSection = null,
  data,
  mode,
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

  const item = (p: ContextProject, slug: string, label: string, icon: RailIconName) => link(slug, sidebarHref(p.slug, slug, search), view === slug, label, icon);

  const group = (section: string) =>
    project
      ? VIEWS.filter((v) => v.section === section && viewOffered(v.slug, data, view)).map((v) => item(project, v.slug, v.label, v.slug as RailIconName))
      : null;

  const orgOn = orgSection === null ? null : orgNavActive(orgSection);
  // Catalog can be empty (main-sandbox ships no Catalog pages); then it takes no room.
  const catalog = group("Catalog");

  return (
    <aside className={`rl rl--${drawer ? "drawer" : mode}`} aria-label="Sidebar">
      <div className="rl-panel">
        <nav className="rl-nav" aria-label="Pages">
          {project ? (
            <>
              <div className="rl-group">{group("Monitor")}</div>
              <hr className="rl-sep" />
              {catalog?.length ? (
                <>
                  <div className="rl-group">{catalog}</div>
                  <hr className="rl-sep" />
                </>
              ) : null}
              <div className="rl-group">
                {group("Configure")}
                {item(project, PROJECT_SETTINGS.slug, PROJECT_SETTINGS.label, "settings")}
              </div>
            </>
          ) : org ? (
            <div className="rl-group">{ORG_NAV.map((n) => link(n.item, orgHref(org.slug, n.section), orgOn === n.item, n.label, ORG_ICONS[n.item]))}</div>
          ) : null}
        </nav>
        {drawer ? null : (
          <div className="rl-foot">
            {/* Supabase's control is an icon-only tiny text Button (Sidebar.tsx:117-122), no label. */}
            <button ref={controlRef} type="button" className={`rl-control${control ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={control} aria-label="Sidebar control" data-tip={tips && mode === "collapsed" && !control ? "Sidebar control" : undefined} onClick={() => setControl((c) => !c)}>
              <RailIcon name="panel" />
            </button>
            <PopMenu open={control} onClose={() => setControl(false)} triggerRef={controlRef} label="Sidebar control" align="side-up">
              <p className="menu-label">Sidebar control</p>
              {MODES.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={mode === m.value}
                  className="cp-sitem"
                  onClick={() => {
                    onMode(m.value);
                    setControl(false);
                  }}
                >
                  <span className="lb">{m.label}</span>
                  {mode === m.value ? (
                    <span className="sl">
                      <Icon name="check" />
                    </span>
                  ) : null}
                </button>
              ))}
            </PopMenu>
          </div>
        )}
      </div>
    </aside>
  );
}
