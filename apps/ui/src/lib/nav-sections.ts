// Sidebar sections and the mobile bar's context (#998). Pure; safe in Client Components.
import { PROJECT_SETTINGS, SECTIONS, VIEWS, type Section } from "./data";

export type View = (typeof VIEWS)[number];

/** The project's pages under their section headings (Monitor, Catalog, Configure), in nav order. */
export function navGroups(): { section: Section; views: View[] }[] {
  return SECTIONS.map((section) => ({ section, views: VIEWS.filter((v) => v.section === section) }));
}

/** What the project has, for the views offered only once their data exists. */
export interface ViewData {
  /** The install released the browser app's pages (sections.rum): offers Real users. */
  rum: boolean;
  /** The install released the Logs page (sections.logs). */
  logs?: boolean;
}

/**
 * Whether the sidebar offers a view (the data gate): Real users and Logs wait for the install to
 * release them; every other view is always offered, and so is the page
 * that is open (a link may lead there first).
 */
export function viewOffered(slug: string, data: ViewData, current: string): boolean {
  if (slug === current) return true;
  if (slug === "rum") return data.rum;
  if (slug === "logs") return data.logs === true;
  // Only a title so far: listed again when its content ships (task 04-trace-dependencies).
  if (slug === "dependencies") return false;
  return true;
}

/**
 * The page name the mobile bar shows (D7: the nav label): a project view's label, Project settings,
 * Account settings in account scope; empty in organization scope (Supabase's: the org crumb is the
 * last one) and when unknown.
 */
export function viewLabel(view: string, scope: { orgScope: boolean; account: boolean }): string {
  if (scope.account) return "Account settings";
  if (scope.orgScope) return "";
  if (view === PROJECT_SETTINGS.slug) return PROJECT_SETTINGS.label;
  return VIEWS.find((v) => v.slug === view)?.label ?? "";
}

// ------------------------------------------------------------------ the grouped sidebar (Figma 3.30)
// One list: plain rows (pages without sub-pages) and areas that open to show their pages, one at a
// time; Access and Project settings sit at the foot. Pages and Project settings that have their own
// section menu (Real users, settings) stay plain rows. Built from whatever views this build has, so a
// module branch that adds views to VIEWS lands in its place without touching the sidebar.

/** A plain sidebar row: one page, an icon, no sub-pages. */
export interface NavLeaf {
  kind: "item";
  slug: string;
  label: string;
  icon: string;
}

/** An area: an icon row that opens to list its pages. */
export interface NavArea {
  kind: "area";
  id: string;
  label: string;
  icon: string;
  pages: { slug: string; label: string }[];
}

export interface NavTree {
  main: (NavLeaf | NavArea)[];
  foot: NavLeaf[];
}

type Entry = { item: string } | { area: { id: string; label: string; icon: string; pages: string[] } };

/** The order of the main list, top to bottom (Figma: Incidents, Releases, Apps, API, Logs, Traces, Real users). */
const MAIN: readonly Entry[] = [
  { item: "incidents" },
  { item: "releases" },
  { item: "apps" },
  { area: { id: "api", label: "API", icon: "api", pages: ["explore", "traffic", "performance", "errors", "consumers"] } },
  { area: { id: "logs", label: "Logs", icon: "logs", pages: ["logs", "log-patterns", "log-alerts"] } },
  { area: { id: "traces", label: "Traces", icon: "traces", pages: ["traces", "spans", "dependencies"] } },
  { item: "rum" },
];
const FOOT = ["access", PROJECT_SETTINGS.slug] as const;
/** A page's label inside its area when it differs from its view label (Logs › Explorer): an area's first page under a name of its own, so it never repeats the area's ("Traces / Traces"). */
const PAGE_LABEL: Record<string, string> = { logs: "Explorer", traces: "Explorer" };

/**
 * The sidebar for the views this build has (`views`, VIEWS by default) and the data gate
 * (viewOffered). Areas with no offered page are left out; an area with any page is drawn as an area,
 * even with one page (Figma 4.1 Sidebar: API, Logs and Traces are always an area row with its pages
 * under it), so every area opens, shows its current page and folds the same way. A view the layout
 * does not place yet becomes a plain row at the end of the main list.
 */
export function navTree(data: ViewData, current: string, views: readonly { slug: string; label: string }[] = VIEWS): NavTree {
  const offered = new Map(views.filter((v) => viewOffered(v.slug, data, current)).map((v) => [v.slug, v.label]));
  const placed = new Set<string>([...FOOT]);
  const leaf = (slug: string, label: string, icon = slug): NavLeaf => ({ kind: "item", slug, label, icon });
  const main: (NavLeaf | NavArea)[] = [];
  for (const e of MAIN) {
    if ("item" in e) {
      placed.add(e.item);
      const label = offered.get(e.item);
      if (label) main.push(leaf(e.item, label));
      continue;
    }
    for (const p of e.area.pages) placed.add(p);
    const pages = e.area.pages.filter((p) => offered.has(p)).map((p) => ({ slug: p, label: PAGE_LABEL[p] ?? offered.get(p) ?? p }));
    if (pages.length > 0) main.push({ kind: "area", id: e.area.id, label: e.area.label, icon: e.area.icon, pages });
  }
  for (const [slug, label] of offered) if (!placed.has(slug)) main.push(leaf(slug, label));
  const foot = FOOT.flatMap((slug) => (slug === PROJECT_SETTINGS.slug ? [leaf(slug, PROJECT_SETTINGS.label)] : offered.has(slug) ? [leaf(slug, offered.get(slug) ?? slug)] : []));
  return { main, foot };
}

/** The area that holds `view`, which opens by itself; null when the page is a plain row. */
export function areaOf(tree: NavTree, view: string): string | null {
  for (const e of tree.main) if (e.kind === "area" && e.pages.some((p) => p.slug === view)) return e.id;
  return null;
}
