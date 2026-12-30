// The Apps pages: every app of a project from one read (`GET /traffic/apps`), what state each is in
// and why. Every sentence here is a fact the API returned: a rate, a percentile or a heartbeat time.
// Pure; unit-tested in apps.test.ts.
import { formatPercent, ratio } from "./format";
import type { AppReporting, AppSdk, AppTraffic, EndpointTraffic, QueryRange } from "./identity";
import { LANGUAGES } from "./instrument";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";
import { type TrafficState, formatLatency } from "./traffic";
import { meetsMetrics, metricParam } from "./traffic-metrics";

/** The list's own filters: the states and SDKs to show; empty shows all. */
export interface AppsFilter {
  state: AppStateId[];
  sdk: string[];
}
/** The scope of the Apps pages, in the URL as Traffic writes it, with the list's filters. */
export type AppsScope = Pick<TrafficState, "range" | "env" | "from" | "to" | "metrics"> & Partial<AppsFilter>;
export type AppsQuery = TrafficState & AppsFilter;

/** The list (`/project/<project>/apps`) with its filters, or one app's page with its `slug`; both keep the scope. */
export function appsHref(project: string, q?: AppsScope, slug?: string): string {
  const path = projectHref(project, "apps", slug ? encodeURIComponent(slug) : undefined);
  if (!q) return path;
  const p = new URLSearchParams({ range: q.range, env: envParam(q.env) });
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  // The list's filters stay on the list: an app's page shows that app whole.
  if (slug) return `${path}?${p}`;
  if (q.state?.length) p.set("state", q.state.join(","));
  if (q.sdk?.length) p.set("sdk", q.sdk.join(","));
  for (const m of q.metrics ?? []) p.append("m", metricParam(m));
  return `${path}?${p}`;
}

/** How the apps are laid out, saved with the user's account (`preferences.apps_layout`); cards until they pick. */
export type AppsLayout = "cards" | "list";
export const parseLayout = (v: unknown): AppsLayout => (v === "list" ? "list" : "cards");

/** The 5xx share from which an app is failing, and from which it is degraded. */
export const FAILING_5XX = 0.05;
export const DEGRADED_5XX = 0.01;
/** Slow: p95 at least double the period before, and at least this much more (20 ms after 10 ms is noise). */
export const SLOW_FACTOR = 2;
export const SLOW_MIN_MS = 50;

export type AppTone = "error" | "warn" | "ok" | "none";
export type AppKind = "failing" | "silent" | "degraded" | "slow" | "stale" | "healthy" | "idle" | "waiting";

export interface AppState {
  kind: AppKind;
  tone: AppTone;
  label: string;
  /** Why, in numbers; "" when the label says it all. */
  reason: string;
}

/** Whether the app reports, in `env` when one is picked (an environment it never reported from is `never`). */
export function reportingIn(app: Pick<AppTraffic, "reporting">, env: string): { status: AppReporting; last_seen_at: string | null } | null {
  if (!app.reporting) return null;
  if (!env) return app.reporting;
  return app.reporting.environments?.find((e) => e.environment === env) ?? { status: "never", last_seen_at: null };
}

/** A past moment's age, rounded down: `12 min`, `3 h`, `2 days`. */
export function ageText(at: string | number, now: number): string {
  const m = Math.max(1, Math.floor((now - (typeof at === "number" ? at : Date.parse(at))) / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? "day" : "days"}`;
}

/** `5xx rose from 0.3% to 26.0%`, or `5xx is 26.0%` without a lower rate before. */
function risen(what: string, before: number | undefined, cur: number, format: (n: number) => string): string {
  return before !== undefined && before < cur && format(before) !== format(cur) ? `${what} rose from ${format(before)} to ${format(cur)}` : `${what} is ${format(cur)}`;
}

/** The app's state, the most urgent that applies: silent, failing, stale, degraded, slow, else healthy. */
export function appState(app: AppTraffic, env: string, now: number): AppState {
  const rep = reportingIn(app, env);
  const age = rep?.last_seen_at ? ageText(rep.last_seen_at, now) : "";
  if (rep?.status === "silent" && age) return { kind: "silent", tone: "error", label: "Silent", reason: `last heartbeat ${age} ago` };
  const rate = ratio(app.server_errors, app.requests);
  const prev = app.previous;
  const why5xx = () => risen("5xx", prev && ratio(prev.server_errors, prev.requests), rate, formatPercent);
  if (rate >= FAILING_5XX) return { kind: "failing", tone: "error", label: "Failing", reason: why5xx() };
  if (rep?.status === "stale" && age) return { kind: "stale", tone: "warn", label: "Stale", reason: `last heartbeat ${age} ago` };
  if (rate >= DEGRADED_5XX) return { kind: "degraded", tone: "warn", label: "Degraded", reason: why5xx() };
  if (app.requests > 0 && prev && prev.p95_ms > 0 && app.p95_ms >= prev.p95_ms * SLOW_FACTOR && app.p95_ms - prev.p95_ms >= SLOW_MIN_MS)
    return { kind: "slow", tone: "warn", label: "Degraded", reason: risen("p95", prev.p95_ms, app.p95_ms, formatLatency) };
  if (app.requests > 0) return { kind: "healthy", tone: "ok", label: "Healthy", reason: "" };
  if (rep?.status === "never") return { kind: "waiting", tone: "none", label: env ? `No data from ${env}` : "No data yet", reason: "" };
  return { kind: "idle", tone: "none", label: "No requests", reason: "" };
}

/** `Failing · 5xx rose from 0.3% to 26.0%`. */
export const stateText = (s: AppState) => (s.reason ? `${s.label} · ${s.reason}` : s.label);

/** The state beside an app's name on its card: `Failing`, `Silent for 3 h`. */
export const stateShort = (s: AppState) => (s.kind === "silent" || s.kind === "stale" ? s.reason.replace(/^last heartbeat (.+) ago$/, `${s.label} for $1`) : s.label);

/** The number behind the state, which the card shows in the state's color. */
export const stateNumber = (s: AppState): "5xx rate" | "p95" | null => (s.kind === "failing" || s.kind === "degraded" ? "5xx rate" : s.kind === "slow" ? "p95" : null);

export interface AppRow {
  app: AppTraffic;
  state: AppState;
}

export type AppStateId = "failing" | "silent" | "degraded" | "stale" | "healthy" | "idle";
/** The states the list filters by, worst first; slow apps read "Degraded" and count there. */
export const APP_STATES: readonly { id: AppStateId; label: string; tone: AppTone; kinds: readonly AppKind[] }[] = [
  { id: "failing", label: "Failing", tone: "error", kinds: ["failing"] },
  { id: "silent", label: "Silent", tone: "error", kinds: ["silent"] },
  { id: "degraded", label: "Degraded", tone: "warn", kinds: ["degraded", "slow"] },
  { id: "stale", label: "Stale", tone: "warn", kinds: ["stale"] },
  { id: "healthy", label: "Healthy", tone: "ok", kinds: ["healthy"] },
  { id: "idle", label: "No requests", tone: "none", kinds: ["idle", "waiting"] },
];

type Params = Record<string, string | string[] | undefined>;

/** `?state=` and `?sdk=` as comma-separated lists; unknown states are dropped. */
export function parseAppsFilter(raw: Params): AppsFilter {
  const list = (v: string | string[] | undefined) => [...new Set([v ?? []].flat().flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean))].slice(0, 20);
  return { state: APP_STATES.map((s) => s.id).filter((id) => list(raw.state).includes(id)), sdk: list(raw.sdk) };
}

/** `values` with `v` added, or taken out when it is in. */
export const toggled = <T extends string>(values: readonly T[], v: T): T[] => (values.includes(v) ? values.filter((x) => x !== v) : [...values, v]);

/** The rows in one of the picked states, running one of the picked SDKs and meeting every number's condition. */
export function filterRows(rows: readonly AppRow[], f: AppsFilter & Pick<TrafficState, "metrics">): AppRow[] {
  const kinds = APP_STATES.filter((s) => f.state.includes(s.id)).flatMap((s) => s.kinds);
  return rows.filter((r) => (kinds.length === 0 || kinds.includes(r.state.kind)) && (f.sdk.length === 0 || appSdks(r.app).some((s) => f.sdk.includes(s.name))) && meetsMetrics(r.app, f.metrics ?? []));
}

/** What the list can be filtered by, each value with how many apps have it under the other filters. */
export interface AppsFacets {
  state: { value: AppStateId; label: string; tone: AppTone; count: number }[];
  sdk: { value: string; label: string; count: number }[];
}

export function appFacets(rows: readonly AppRow[], q: AppsFilter & Pick<TrafficState, "metrics">): AppsFacets {
  const byState = filterRows(rows, { ...q, state: [] });
  const bySdk = filterRows(rows, { ...q, sdk: [] });
  // A picked SDK stays listed even when no app reports it any more.
  const labels = new Map([...q.sdk.map((n) => [n, sdkLabel(n)] as const), ...rows.flatMap((r) => appSdks(r.app)).map((s) => [s.name, s.label] as const)]);
  return {
    state: APP_STATES.map((s) => ({ value: s.id, label: s.label, tone: s.tone, count: byState.filter((r) => s.kinds.includes(r.state.kind)).length })),
    sdk: [...labels].map(([value, label]) => ({ value, label, count: bySdk.filter((r) => appSdks(r.app).some((s) => s.name === value)).length })).sort((a, b) => a.label.localeCompare(b.label, "en")),
  };
}

const RANK: Record<AppKind, number> = { failing: 0, silent: 1, degraded: 2, slow: 2, stale: 2, healthy: 3, idle: 4, waiting: 5 };

/** Every app with its state, worst first, then the busiest, then by name. */
export function appRows(apps: readonly AppTraffic[], env: string, now: number): AppRow[] {
  return apps
    .map((app) => ({ app, state: appState(app, env, now) }))
    .sort((a, b) => RANK[a.state.kind] - RANK[b.state.kind] || b.app.requests - a.app.requests || a.app.name.localeCompare(b.app.name, "en"));
}

/** The list's one-line answer: `4 of 12 apps need attention`. */
export function attentionText(rows: readonly AppRow[]): string {
  const n = rows.filter((r) => r.state.tone === "error" || r.state.tone === "warn").length;
  const apps = `${rows.length} ${rows.length === 1 ? "app" : "apps"}`;
  return n === 0 ? `${apps}, none ${rows.length === 1 ? "needs" : "need"} attention` : `${n} of ${apps} ${n === 1 ? "needs" : "need"} attention`;
}

const BEFORE: Record<QueryRange, string> = { "1h": "the hour before", "6h": "the 6 hours before", "24h": "the day before", "7d": "the 7 days before" };
/** The window the API compares with, in words. */
export const beforeWords = (q: Pick<AppsScope, "range" | "from" | "to">): string => (q.from && q.to ? "the period before" : BEFORE[q.range]);

/** How long no request has arrived: since the end of the last bucket that has one; "" under an hour or without any. */
export function quietFor(points: AppTraffic["points"], bucketSeconds: number, now: number): string {
  const last = points?.findLast((p) => p.requests > 0);
  if (!last) return "";
  const end = Date.parse(last.ts) + bucketSeconds * 1000;
  return now - end >= 3_600_000 ? ageText(end, now) : "";
}

/** An SDK's name for people: `Node.js SDK`; one APILens does not publish is shown as sent. */
function sdkLabel(name: string): string {
  const lang = LANGUAGES.find((l) => l.sdk?.split(":").at(-1) === name);
  return lang ? `${lang.label} SDK` : name;
}

/** The SDKs an app reported, each with its label. */
export const appSdks = (app: Pick<AppTraffic, "reporting">) => (app.reporting?.sdks ?? []).map((s) => ({ name: s.name, label: sdkLabel(s.name) }));

/** The SDKs an app runs, with their versions: `Node.js SDK 0.4.2`. */
export function sdkText(sdks: readonly AppSdk[] | null | undefined): string {
  return (sdks ?? [])
    .map((s) => [sdkLabel(s.name), (s.versions ?? []).join(", ")].filter(Boolean).join(" "))
    .join(" · ");
}

/** How many endpoints an app's page lists. */
export const APP_ENDPOINTS = 10;

/** The endpoints with the most 5xx first, then the busiest; routes without requests are left out. */
export function worstEndpoints(endpoints: readonly EndpointTraffic[]): EndpointTraffic[] {
  return endpoints
    .filter((e) => e.requests > 0)
    .sort((a, b) => b.server_errors - a.server_errors || b.requests - a.requests)
    .slice(0, APP_ENDPOINTS);
}

export const APPS_LOAD_FAILED = "We couldn’t load this project’s apps just now.";
