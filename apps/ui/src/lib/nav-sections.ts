// Sidebar sections and the mobile bar's context (#998). Pure; safe in Client Components.
import { PROJECT_SETTINGS, SECTIONS, VIEWS, type Section } from "./data";

export type View = (typeof VIEWS)[number];

/** The project's pages under their section headings (Monitor, Catalog, Configure), in nav order. */
export function navGroups(): { section: Section; views: View[] }[] {
  return SECTIONS.map((section) => ({ section, views: VIEWS.filter((v) => v.section === section) }));
}

/** What the project has, for the views offered only once their data exists. */
export interface ViewData {
  /** Any LLM call (ADR 0011): offers AI. */
  ai: boolean;
  /** The install released the browser app's pages (sections.rum): offers Session replay. */
  rum: boolean;
  /** The install released the Logs page (sections.logs). */
  logs?: boolean;
}

/**
 * Whether the sidebar offers a view (the data gate): AI waits for the project's first LLM call and
 * Session replay for the install to release it; every other view is always offered, and so is the page
 * that is open (a link may lead there first).
 */
export function viewOffered(slug: string, data: ViewData, current: string): boolean {
  if (slug === current) return true;
  if (slug === "ai") return data.ai;
  if (slug === "replays") return data.rum;
  if (slug === "logs") return data.logs === true;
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
