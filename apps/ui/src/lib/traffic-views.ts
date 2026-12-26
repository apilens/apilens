// Saved views of Traffic (Figma 5.10, 2026-12-27): a view keeps the page's state as the URL writes
// it (range or window, environment, app, method, endpoint, consumer, status, the table's metric
// conditions), never the view it is on. The surface is "endpoints"; the stored filter is
// `{ query: "<search params>" }`, as Explore's views store theirs.
import type { SavedView } from "./identity";
import { type TrafficState, parseTrafficQuery, trafficHref } from "./traffic";

/** The search params a view keeps for `q`: the URL's, without the view. */
export function trafficStateQuery(q: TrafficState): string {
  const url = trafficHref("x", { ...q, view: "" });
  const at = url.indexOf("?");
  return at < 0 ? "" : url.slice(at + 1);
}

/** A query string read through the page's own parser and written again, so only what Traffic knows stays. */
export function trafficViewQuery(raw: string): string {
  const sp = new URLSearchParams(raw);
  return trafficStateQuery(parseTrafficQuery(Object.fromEntries([...new Set(sp.keys())].map((k) => [k, sp.getAll(k)]))));
}

/** The state a view keeps. */
export function trafficViewState(v: Pick<SavedView, "filter">): TrafficState {
  const raw = typeof v.filter?.query === "string" ? v.filter.query : "";
  const sp = new URLSearchParams(raw);
  return parseTrafficQuery(Object.fromEntries([...new Set(sp.keys())].map((k) => [k, sp.getAll(k)])));
}
