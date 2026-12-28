"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { sidebarHref } from "@/lib/nav-scope";
import { type NavArea, type NavLeaf, type ViewData, areaOf, navTree } from "@/lib/nav-sections";
import { ORG_NAV, type OrgNavItem, orgHref, orgNavActive } from "@/lib/routes";
import type { ContextOrg, ContextProject } from "@/lib/scope";
import { toggleSidebar, useSidebarCollapsed } from "@/lib/sidebar";
import { PopMenu } from "../pop-menu";
import { RailIcon, type RailIconName, isRailIcon } from "./rail-icons";

/** The org rail's icon for each item. */
const ORG_ICONS: Record<OrgNavItem, RailIconName> = { projects: "boxes", team: "users", settings: "settings" };

/** Puts the keyboard on a collapsed area's first page when the keyboard opens its menu (a stable ref: once per open). */
const focusFirst = (el: HTMLAnchorElement | null) => el?.focus();

/**
 * An area (API, Logs, Traces): opens its pages under it, or, while the sidebar is collapsed, in a
 * menu beside its icon: on hover, or by a tap or Enter where nothing hovers. The sidebar itself never
 * changes width for it.
 */
function Area({ area, view, hrefOf, open, onOpen, collapsed }: { area: NavArea; view: string; hrefOf: (slug: string) => string; open: boolean; onOpen: (open: boolean) => void; collapsed: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  // How the menu was opened: the pointer leaving closes only a menu the pointer opened.
  const [menu, setMenu] = useState<false | "pointer" | "keys">(false);
  useEffect(() => setMenu(false), [view, collapsed]);
  // Short waits: passing over the icons opens nothing, and the gap between icon and menu can be crossed.
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const hover = (over: boolean) => (e: PointerEvent) => {
    if (!collapsed || e.pointerType === "touch") return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMenu((m) => (over ? m || "pointer" : m === "pointer" ? false : m)), over ? 80 : 200);
  };
  const holds = area.pages.some((p) => p.slug === view);
  const isOpen = collapsed ? menu !== false : open;
  const pages = area.pages.map((p, i) => (
    <Link key={p.slug} ref={menu === "keys" && i === 0 ? focusFirst : undefined} href={hrefOf(p.slug)} className={`rl-page${p.slug === view ? " on" : ""}`} aria-current={p.slug === view ? "page" : undefined} onClick={() => setMenu(false)}>
      {p.label}
    </Link>
  ));
  return (
    // The menu is a React child, so moving into it does not count as leaving.
    <div className="rl-areawrap" onPointerEnter={hover(true)} onPointerLeave={hover(false)}>
      <button
        ref={trigger}
        type="button"
        className={`rl-item rl-area${isOpen ? " is-open" : ""}${holds ? " has-current" : ""}`}
        aria-expanded={isOpen}
        aria-haspopup={collapsed ? "dialog" : undefined}
        aria-controls={collapsed ? undefined : `rl-pages-${area.id}`}
        data-tip={menu ? undefined : area.label}
        // detail 0: Enter or Space. A click never closes the menu that hovering just opened.
        onClick={(e) => (collapsed ? setMenu(e.detail > 0 ? "pointer" : menu ? false : "keys") : onOpen(!open))}
      >
        <span className="rl-ic">
          <RailIcon name={iconOf(area.icon)} />
        </span>
        <span className="rl-lb">{area.label}</span>
        <span className="rl-chev" aria-hidden="true">
          <RailIcon name="chevron" className="rl-chev-svg" />
        </span>
      </button>
      {collapsed ? (
        <PopMenu open={menu !== false} onClose={() => setMenu(false)} triggerRef={trigger} label={`${area.label} pages`} align="side" role="dialog" width={200}>
          <p className="menu-label">{area.label}</p>
          <div className="rl-pages">{pages}</div>
        </PopMenu>
      ) : open ? (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring a legend and borders; the area button already names the group.
        <div id={`rl-pages-${area.id}`} className="rl-pages" role="group" aria-label={area.label}>
          {pages}
        </div>
      ) : null}
    </div>
  );
}

const iconOf = (name: string): RailIconName => (isRailIcon(name) ? name : "explore");

/**
 * The left sidebar (Figma 4.5 Sidebar · steady). In project scope it is one list from navTree: plain
 * rows for pages without sub-pages, then areas (API, Logs, Traces) that list their pages, one open at
 * a time; the area holding the current page opens by itself. Access and Project settings follow
 * under a divider (Figma 3.30, 2026-12-28); the collapse button stays at the foot while the list scrolls. Page links keep the current `range` and `env` (#992). In organization
 * and account scope (no `project`): Projects, Team and Organization settings, with `orgSection`
 * naming the one on. Open or collapsed to icons by the button at its foot or `[`, never by hovering
 * (lib/sidebar.ts); the phone drawer always shows names.
 */
export function Rail({
  project,
  org,
  view,
  orgSection = null,
  data,
}: {
  project?: ContextProject;
  org?: ContextOrg;
  view: string;
  orgSection?: string | null;
  /** What the project has, for the views offered only once their data exists (viewOffered). */
  data: ViewData;
}) {
  const search = useSearchParams();
  const collapsed = useSidebarCollapsed();
  const toggle = collapsed ? "Expand sidebar" : "Collapse sidebar";
  const link = (key: string, href: string, on: boolean, label: string, icon: RailIconName) => {
    return (
      <Link key={key} href={href} className={`rl-item${on ? " on" : ""}`} aria-current={on ? "page" : undefined} data-tip={label}>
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
  const leaf = (p: ContextProject, e: NavLeaf) => link(e.slug, sidebarHref(p.slug, e.slug, search), view === e.slug, e.label, iconOf(e.icon));
  const area = (p: ContextProject, a: NavArea) => (
    <Area key={a.id} area={a} view={view} hrefOf={(slug) => sidebarHref(p.slug, slug, search)} open={open === a.id} onOpen={(o) => setOpen(o ? a.id : null)} collapsed={collapsed} />
  );

  const orgOn = orgSection === null ? null : orgNavActive(orgSection);

  return (
    <aside className="rl" aria-label="Sidebar">
      <nav className="rl-panel" aria-label="Pages">
        <div className="rl-nav">
          {project && tree ? (
            <>
              <div className="rl-group">{tree.main.map((e) => (e.kind === "area" ? area(project, e) : leaf(project, e)))}</div>
              {tree.foot.length > 0 ? (
                <>
                  <hr className="rl-sep" />
                  <div className="rl-group">{tree.foot.map((e) => leaf(project, e))}</div>
                </>
              ) : null}
            </>
          ) : org ? (
            <div className="rl-group">{ORG_NAV.map((n) => link(n.item, orgHref(org.slug, n.section), orgOn === n.item, n.label, ORG_ICONS[n.item]))}</div>
          ) : null}
        </div>
        <div className="rl-group rl-foot">
          {/* Pinned to the bottom and left-aligned, so it stays in the same spot open or collapsed. Its label says what a click does. */}
          <button type="button" className="rl-item" aria-label={toggle} aria-keyshortcuts="[" data-tip={`${toggle}  [`} onClick={toggleSidebar}>
            <span className="rl-ic">
              <RailIcon name="panel" />
            </span>
            <span className="rl-lb">{toggle}</span>
            <kbd className="rl-ct">[</kbd>
          </button>
        </div>
      </nav>
    </aside>
  );
}
