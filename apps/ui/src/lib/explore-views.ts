// Saved views of Explore (Figma 5.1 Final · Explore, Popover/Explore/Views 63:3701): a view keeps
// the page's state as the URL writes it (range or window, conditions), never the open request.
// The surface is "explore"; the stored filter is `{ query: "<search params>" }`, as Logs stores its.
import { type ExploreQuery, exploreUrl, readExploreUrl } from "./explore-query";
import type { SavedView } from "./identity";

/** A view's longest name (the API's limit). */
export const VIEW_NAME_MAX = 128;

/** The search params a view keeps for `q`: the URL's, without the open request. */
export function viewQuery(q: ExploreQuery): string {
  const url = exploreUrl("x", { ...q, id: undefined });
  const at = url.indexOf("?");
  return at < 0 ? "" : url.slice(at + 1);
}

/** The state a view keeps, read back through the page's own URL parser (so only what it knows stays). */
export function viewState(filter: Record<string, unknown> | null): ExploreQuery {
  const raw = typeof filter?.query === "string" ? filter.query : "";
  const sp = new URLSearchParams(raw);
  return readExploreUrl(Object.fromEntries([...new Set(sp.keys())].map((k) => [k, sp.getAll(k)])));
}

/** The URL parameter naming the view the page is on. */
export const VIEW_PARAM = "view";

/** A view id as the URL may carry it (a UUID), or null. */
export const viewParam = (v: unknown): string | null => (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null);

/** `url` naming the view `id` (or none): `?view=` is the page's, so a reload or a shared link stays on the view. */
export function withView(url: string, id: string | null): string {
  if (!id) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${VIEW_PARAM}=${encodeURIComponent(id)}`;
}

/** The Explore page of a view, on that view. */
export const viewHref = (project: string, v: Pick<SavedView, "id" | "filter">) => withView(exploreUrl(project, viewState(v.filter)), v.id);

/** Whether `q` is what `v` keeps. */
export const sameView = (v: Pick<SavedView, "filter">, q: ExploreQuery) => viewQuery(viewState(v.filter)) === viewQuery(q);

/** The menu's two groups: the user's own views, then the others shared with the project; each by name, narrowed by `find`. */
export function viewGroups(views: readonly SavedView[], userId: string, find = ""): { mine: SavedView[]; shared: SavedView[] } {
  const needle = find.trim().toLowerCase();
  const hit = (v: SavedView) => !needle || v.name.toLowerCase().includes(needle);
  const byName = (a: SavedView, b: SavedView) => a.name.localeCompare(b.name);
  return {
    mine: views.filter((v) => v.created_by === userId && hit(v)).sort(byName),
    shared: views.filter((v) => v.created_by !== userId && v.shared && hit(v)).sort(byName),
  };
}
