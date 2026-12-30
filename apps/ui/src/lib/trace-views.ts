// Saved views of Traces: a view keeps the page's state as the URL writes it (range or window,
// environment, app and every filter, the sort), never the view it is on nor an open trace. The
// surface is "traces"; the stored filter is `{ query: "<search params>" }`, as Explore's and
// Traffic's views store theirs.
import type { SavedView } from "./identity";
import { type TracesQuery, parseTracesQuery, tracesSearch } from "./traces";
import { VIEW_PARAM } from "./explore-views";

/** The search params a view keeps for `q`. */
export function traceStateQuery(q: TracesQuery): string {
  return tracesSearch(q).replace(/^\?/, "");
}

const record = (raw: string) => {
  const sp = new URLSearchParams(raw);
  return Object.fromEntries([...new Set(sp.keys())].map((k) => [k, sp.getAll(k)]));
};

/** A query string read through the page's own parser and written again, so only what Traces knows stays. */
export function traceViewQuery(raw: string, defaultEnv = ""): string {
  return traceStateQuery(parseTracesQuery(record(raw), defaultEnv));
}

/** The state a view keeps. */
export function traceViewState(v: Pick<SavedView, "filter">, defaultEnv = ""): TracesQuery {
  return parseTracesQuery(record(typeof v.filter?.query === "string" ? v.filter.query : ""), defaultEnv);
}

/** The open view's id in a page URL's search params, or "". */
export function openViewOf(params: URLSearchParams): string {
  const id = params.get(VIEW_PARAM) ?? "";
  return /^[0-9a-f-]{36}$/i.test(id) ? id : "";
}
