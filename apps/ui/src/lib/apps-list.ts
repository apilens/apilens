// The Apps overview's list (#591): every app of the project from one read (`GET /traffic/apps`),
// searched, sorted and paged across all of them, as a table (the default) or cards. Its state is
// in the URL: `?range=&env=&q=&sort=&dir=&view=` and the shared `?page=&per=`. Pure helpers,
// unit-tested in apps-list.test.ts.
import { type AppHealth, type AttentionInput, appHealth, appsHref, attentionRank, healthSetByIncident } from "./apps";
import type { AppReporting, AppTraffic, QueryRange } from "./identity";
import { matchesQuery } from "./list-search";
import type { ParamsInput } from "./pagination";
import { DEFAULT_RANGE, TRAFFIC_RANGES } from "./traffic";

export type AppsSort = "attention" | "name" | "requests" | "errors" | "p95" | "apdex" | "seen";
export type SortDir = "asc" | "desc";
export type AppsLayout = "table" | "cards";

export const APPS_SORTS: readonly AppsSort[] = ["attention", "name", "requests", "errors", "p95", "apdex", "seen"];

export interface AppsQuery {
  range: QueryRange;
  /** An environment name; "" for all. */
  env: string;
  /** The search over app names and slugs. */
  q: string;
  sort: AppsSort;
  dir: SortDir;
  view: AppsLayout;
}

/** The direction a column sorts in when first picked: names A to Z, worst first, the rest most first. */
export function defaultDir(sort: AppsSort): SortDir {
  return sort === "name" || sort === "attention" || sort === "apdex" ? "asc" : "desc";
}

function one(params: ParamsInput, key: string): string {
  const v = params instanceof URLSearchParams ? params.get(key) : params[key];
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

export function parseAppsQuery(params: ParamsInput): AppsQuery {
  const range = one(params, "range") as QueryRange;
  const sort = one(params, "sort") as AppsSort;
  const s = APPS_SORTS.includes(sort) ? sort : "attention";
  const dir = one(params, "dir");
  return {
    range: TRAFFIC_RANGES.includes(range) ? range : DEFAULT_RANGE,
    env: one(params, "env").slice(0, 64),
    q: one(params, "q").trim().slice(0, 200),
    sort: s,
    dir: dir === "asc" || dir === "desc" ? dir : defaultDir(s),
    view: one(params, "view") === "cards" ? "cards" : "table",
  };
}

/**
 * The overview's URL with `patch` applied, defaults left out. A change of anything but the layout
 * starts over at page 1 (the page size is kept).
 */
export function appsListHref(project: string, q: AppsQuery, patch: Partial<AppsQuery> = {}, per?: number): string {
  const n = { ...q, ...patch };
  const p = new URLSearchParams();
  if (n.range !== DEFAULT_RANGE) p.set("range", n.range);
  if (n.env) p.set("env", n.env);
  if (n.q) p.set("q", n.q);
  if (n.sort !== "attention") p.set("sort", n.sort);
  if (n.dir !== defaultDir(n.sort)) p.set("dir", n.dir);
  if (n.view !== "table") p.set("view", n.view);
  if (per) p.set("per", String(per));
  const s = p.toString();
  return s ? `${appsHref(project)}?${s}` : appsHref(project);
}

/** The link of a column header: that column in its first direction, or the other way when it is the sort already. */
export function sortHref(project: string, q: AppsQuery, sort: AppsSort, per?: number): string {
  const dir = q.sort === sort ? (q.dir === "asc" ? "desc" : "asc") : defaultDir(sort);
  return appsListHref(project, q, { sort, dir }, per);
}

/** One app as the list shows it: its read and what is derived from it once. */
export interface AppRow {
  app: AppTraffic;
  health: AppHealth;
  reporting: AppReporting | null;
  /** True when an open Incident, not the 5xx share, sets the health. */
  incidentSet: boolean;
}

/** `incidents` is whether the Incidents section is released; without it health reads the 5xx share alone. */
export function appRow(app: AppTraffic, incidents = true): AppRow {
  const severity = incidents ? (app.open_incident_severity ?? null) : null;
  return { app, health: appHealth(app, severity), reporting: app.reporting?.status ?? null, incidentSet: healthSetByIncident(app, severity) };
}

export function attentionOf(r: AppRow): AttentionInput {
  return { health: r.health, reporting: r.reporting };
}

/** Rows whose name or slug matches the search. */
export function searchApps(rows: readonly AppRow[], q: string): AppRow[] {
  return q ? rows.filter((r) => matchesQuery(q, [r.app.name, r.app.slug])) : [...rows];
}

const byName = (a: AppRow, b: AppRow) => a.app.name.localeCompare(b.app.name, "en", { sensitivity: "base" }) || a.app.slug.localeCompare(b.app.slug);

/** An app without requests sorts after the others on traffic columns, whichever the direction. */
function metric(sort: AppsSort, r: AppRow): number | null {
  const a = r.app;
  switch (sort) {
    case "requests":
      return a.requests;
    case "errors":
      return a.requests > 0 ? a.error_rate : null;
    case "p95":
      return a.requests > 0 ? a.p95_ms : null;
    case "apdex":
      return a.apdex;
    case "seen": {
      const t = a.reporting?.last_seen_at ? Date.parse(a.reporting.last_seen_at) : Number.NaN;
      return Number.isNaN(t) ? null : t;
    }
    default:
      return null;
  }
}

/**
 * Rows in the picked order, across every app (not one page). Attention is worst first (failing,
 * degraded, not reporting, the rest) with the busiest first inside each rank; ties fall to name.
 */
export function sortApps(rows: readonly AppRow[], sort: AppsSort, dir: SortDir): AppRow[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === "name") return sign * byName(a, b);
    if (sort === "attention") {
      const d = attentionRank(attentionOf(a)) - attentionRank(attentionOf(b));
      return sign * d || b.app.requests - a.app.requests || byName(a, b);
    }
    const x = metric(sort, a);
    const y = metric(sort, b);
    if (x === null || y === null) return x === y ? byName(a, b) : x === null ? 1 : -1;
    return sign * (x - y) || byName(a, b);
  });
}

/** A change against the window before: `up` or `down` by `text`, and whether that is bad news. */
export interface Change {
  dir: "up" | "down";
  text: string;
  bad: boolean;
}

/** Below this, a change is noise and not shown. */
const MIN_RELATIVE = 0.05;

/** The relative change of a count or a latency, `+12%`; null without a baseline or when it barely moved. */
export function relativeChange(cur: number, prev: number | undefined, higherIsBad: boolean | null): Change | null {
  if (prev === undefined || prev <= 0 || !Number.isFinite(cur)) return null;
  const r = (cur - prev) / prev;
  if (Math.abs(r) < MIN_RELATIVE) return null;
  const pct = Math.abs(r) >= 10 ? `${Math.round(Math.abs(r))}×` : `${Math.round(Math.abs(r) * 100)}%`;
  const up = r > 0;
  return { dir: up ? "up" : "down", text: pct, bad: higherIsBad === null ? false : up === higherIsBad };
}

/** The change of a rate in percentage points, `+1.2 pts`; null without a baseline or under 0.1 points. */
export function pointChange(cur: number, prev: number | undefined): Change | null {
  if (prev === undefined || !Number.isFinite(cur)) return null;
  const d = (cur - prev) * 100;
  if (Math.abs(d) < 0.1) return null;
  return { dir: d > 0 ? "up" : "down", text: `${Math.abs(d).toFixed(1)} pts`, bad: d > 0 };
}

/** `Apdex 0.94`, or an em dash without requests. */
export function formatApdex(v: number | null): string {
  return v === null ? "—" : v.toFixed(2);
}
