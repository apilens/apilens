// WARNING-and-above Application log counts beside the Traffic endpoints and the Consumers: read
// from the logs facets, linked to the Logs page. Pure, unit-tested in log-counts.test.ts.
import type { QueryRange } from "./identity";
import { MAX_LOG_FILTERS, logsHref } from "./logs";

/** One page of `GET /logs/facets`. */
export interface FacetPage {
  values: { value: string; label: string; count: number }[] | null;
  has_more: boolean;
}

/** Logs per key; a key the logs have none for is absent. Null where the counts could not be read. */
export type LogCounts = ReadonlyMap<string, number>;

/** The most values a facet read lists, and the furthest offset it pages to (the API's limits). */
export const FACET_PAGE = 50;
const FACET_MAX_OFFSET = 1000;

/** The count of `key`: zero when the list is complete without it, null when the counts are unknown. */
export const countOf = (counts: LogCounts | null, key: string): number | null => (counts === null ? null : (counts.get(key) ?? 0));

/** A count as the table shows it. */
export const warningsLabel = (n: number | null): string => (n === null ? "–" : n.toLocaleString("en-US"));

/** Every value of a facet list, paged; null when a page is unread or the list outgrows the API's paging. */
export async function pagedCounts(read: (offset: number) => Promise<FacetPage | null>): Promise<LogCounts | null> {
  const counts = new Map<string, number>();
  for (let offset = 0; offset <= FACET_MAX_OFFSET; offset += FACET_PAGE) {
    const got = await read(offset);
    if (got === null) return null;
    for (const v of got.values ?? []) counts.set(v.value, v.count);
    if (!got.has_more) return counts;
  }
  return null;
}

/** The counts `load` reads while the Logs section is on; undefined (nothing read, no column) while it is off. */
export async function whenLogsOn(on: boolean, load: () => Promise<LogCounts | null>): Promise<LogCounts | null | undefined> {
  return on ? load() : undefined;
}

/** The key of an endpoint row's count: its app, method and route. */
export const endpointCountKey = (appId: string, method: string, path: string): string => `${appId}\n${method.toUpperCase()} ${path}`;

/** The logs per endpoint for each app the rows belong to (a route two apps serve is two rows, so each app is read alone). */
export async function endpointCountsOf(rows: readonly { app_id: string }[], read: (app: string, offset: number) => Promise<FacetPage | null>): Promise<LogCounts | null> {
  const apps = [...new Set(rows.map((r) => r.app_id))];
  const perApp = await Promise.all(apps.map((app) => pagedCounts((offset) => read(app, offset))));
  const counts = new Map<string, number>();
  for (const [i, got] of perApp.entries()) {
    if (got === null) return null;
    for (const [endpoint, n] of got) counts.set(`${apps[i]}\n${endpoint}`, n);
  }
  return counts;
}

/** The logs per consumer id, read in groups of at most 50 consumers (one `consumer:eq:` alternative each). */
export async function consumerCountsOf(ids: readonly string[], read: (filter: string[]) => Promise<FacetPage | null>): Promise<LogCounts | null> {
  const groups: string[][] = [];
  for (let i = 0; i < ids.length; i += FACET_PAGE) groups.push(ids.slice(i, i + FACET_PAGE).map((id) => `consumer:eq:${id}`));
  const got = await Promise.all(groups.map(read));
  const counts = new Map<string, number>();
  for (const g of got) {
    if (g === null) return null;
    for (const v of g.values ?? []) counts.set(v.value, v.count);
  }
  return counts;
}

/** The Logs page at WARNING and above, under `filters`, in the table's range, window and environment. */
export function warningLogsHref(project: string, scope: { range: QueryRange; env: string; from?: string; to?: string }, filters: string[]): string {
  return logsHref(project, {}, { range: scope.range, env: scope.env === "all" ? "" : scope.env, from: scope.from ?? "", to: scope.to ?? "", level: "warning", filters: filters.slice(0, MAX_LOG_FILTERS) });
}
