// Saved views of Dependencies: a view keeps the page's state as the URL writes it (range or window,
// environment, app, endpoint, kind and Failed only), never an open drawer nor its choices. The
// surface is "dependencies"; the stored filter is `{ query: "<search params>" }`, as Traces' views
// store theirs (trace-views.ts).
import { type DependenciesQuery, closeDrawer, dependenciesSearch, parseDependenciesQuery } from "./dependencies";
import type { SavedView } from "./identity";

/** The search params a view keeps for `q`. */
export function dependencyStateQuery(q: DependenciesQuery): string {
  return dependenciesSearch(closeDrawer(q)).replace(/^\?/, "");
}

const record = (raw: string) => {
  const sp = new URLSearchParams(raw);
  return Object.fromEntries([...new Set(sp.keys())].map((k) => [k, sp.getAll(k)]));
};

/** A query string read through the page's own parser and written again, so only what Dependencies knows stays. */
export function dependencyViewQuery(raw: string, defaultEnv = ""): string {
  return dependencyStateQuery(parseDependenciesQuery(record(raw), defaultEnv));
}

/** The state a view keeps. */
export function dependencyViewState(v: Pick<SavedView, "filter">, defaultEnv = ""): DependenciesQuery {
  return closeDrawer(parseDependenciesQuery(record(typeof v.filter?.query === "string" ? v.filter.query : ""), defaultEnv));
}
