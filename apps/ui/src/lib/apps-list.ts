// The Apps list (`/project/<project>/apps`, Figma 5.15 "Apps list · step 1"): one row per app that
// says, in words, whether it needs someone now. Apps answers "what is running, and is its data
// reaching us"; requests, errors and latency stay on Traffic and Explore. Pure; safe in Client
// Components.
import type { AppTraffic, ManagedApp } from "./identity";
import { lastSeenShort } from "./settings-apps";

/** What a cell shows when there is nothing to say. */
export const NO_VALUE = "—";

/** The row's state, worst first: the order the list is sorted in (apps still waiting for their first data last). */
export const APP_STATUSES = ["not_reporting", "rejecting", "dropping", "new", "old_sdk", "reporting", "waiting"] as const;
export type AppStatus = (typeof APP_STATUSES)[number];

/** The sidebar's words for each state. */
export const STATUS_LABEL: Record<AppStatus, string> = {
  not_reporting: "Not reporting",
  rejecting: "Rejecting data",
  dropping: "Dropping data",
  new: "New",
  old_sdk: "Old SDK",
  waiting: "Waiting for first data",
  reporting: "Reporting",
};

/** Colour only where something is wrong: red for data not arriving, amber for data at risk. */
export type AppTone = "danger" | "warning" | "default" | "muted";
const TONE: Record<AppStatus, AppTone> = {
  not_reporting: "danger",
  rejecting: "danger",
  dropping: "warning",
  old_sdk: "warning",
  new: "default",
  waiting: "muted",
  reporting: "default",
};

/** The SDKs by the name their heartbeats send, as people know them. */
const SDK_LABEL: Record<string, string> = {
  apilenss: "Python",
  "apilens-js-sdk": "Node.js",
  "apilens-java-sdk": "Java",
};
export const sdkLabel = (name: string) => SDK_LABEL[name] ?? name;

/** SDK drop reasons in plain words. */
const DROP_REASON: Record<string, string> = {
  queue_full: "queue full",
  queue_bytes: "queue full",
  retries_exhausted: "sends keep failing",
  non_retryable: "sends refused",
};
const dropWords = (reason: string) => DROP_REASON[reason] ?? reason.replaceAll("_", " ");

export interface AppListRow {
  id: string;
  slug: string;
  name: string;
  status: AppStatus;
  /** The Status cell: the state and, when something is wrong, what. */
  statusText: string;
  tone: AppTone;
  isNew: boolean;
  isDefault: boolean;
  environments: string[];
  /** `v1.9.0`, `2 versions` when live instances run several, or —. */
  version: string;
  /** Live instances (0 when the app reported before but none is live now), or —. */
  instances: string;
  /** `Python 0.6.1`, or —. */
  sdk: string;
  /** The SDK languages the app uses (for the SDK facet). */
  sdks: string[];
  lastSeen: string;
  requestsPerMinute: number;
  rpm: string;
  points: number[];
}

/** HH:MM in the viewer's zone. */
const clock = (iso: string, tz: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz });

/**
 * One row from the app's lifecycle (`GET /projects/{slug}/apps`) and its traffic and reporting
 * (`GET /traffic/apps`, undefined when that read failed or left the app out).
 */
export function appListRow(app: ManagedApp, t: AppTraffic | undefined, now: number, tz = "UTC"): AppListRow {
  const rep = t?.reporting;
  const envs = [...new Set((rep?.environments ?? []).map((e) => e.environment))];
  const sdks = rep?.sdks ?? [];
  const outdated = sdks.find((s) => s.outdated_instances > 0 && s.latest_version);
  const live = rep?.live_instances ?? 0;
  const releases = rep?.releases ?? [];
  const known = (rep?.environments ?? []).length > 0;
  const seen = rep?.last_seen_at ?? app.last_seen_at;
  const today = t?.ingest_today;
  const hasData = Boolean(app.first_seen_at || seen || (t?.requests ?? 0) > 0);

  let status: AppStatus;
  let statusText: string;
  if (!hasData) {
    status = "waiting";
    statusText = STATUS_LABEL.waiting;
  } else if (rep && (rep.status === "stale" || rep.status === "silent") && rep.last_seen_at) {
    status = "not_reporting";
    statusText = `Not reporting since ${lastSeenSince(rep.last_seen_at, now, tz)}`;
  } else if (today && today.rejected > 0) {
    status = "rejecting";
    statusText = `Rejecting data · ${countWords(today.rejected)} refused today`;
  } else if (today && today.sdk_dropped > 0) {
    status = "dropping";
    statusText = `Dropping data · ${today.drop_reason ? dropWords(today.drop_reason) : `${countWords(today.sdk_dropped)} today`}`;
  } else if (app.new) {
    status = "new";
    statusText = app.first_seen_at ? `New · first data ${lastSeenShort(app.first_seen_at, now).toLowerCase()}` : "New";
  } else if (outdated) {
    status = "old_sdk";
    const oldest = outdated.versions?.[0];
    statusText = `${oldest ? `SDK ${oldest}` : "SDK"} is old · latest ${outdated.latest_version}`;
  } else {
    status = "reporting";
    statusText = STATUS_LABEL.reporting;
  }

  const versions = [...new Set(releases.map((r) => r.release).filter(Boolean))];
  const sdk = sdks[0];
  const sdkVersion = sdk ? (sdk.versions ?? []).join(", ") : "";
  return {
    id: app.id,
    slug: app.slug,
    name: app.name || app.slug,
    status,
    statusText,
    tone: TONE[status],
    isNew: app.new,
    isDefault: app.is_default,
    environments: envs,
    version: versions.length > 1 ? `${versions.length} versions` : versions[0] ? versionText(versions[0]) : NO_VALUE,
    instances: live > 0 ? String(live) : known ? "0" : NO_VALUE,
    sdk: sdk ? [sdkLabel(sdk.name), sdkVersion].filter(Boolean).join(" ") : NO_VALUE,
    sdks: [...new Set(sdks.map((s) => sdkLabel(s.name)))],
    lastSeen: seen ? lastSeenShort(seen, now).replace("Just now", "just now") : NO_VALUE,
    requestsPerMinute: t?.requests_per_minute ?? 0,
    rpm: hasData ? perMinute(t?.requests_per_minute ?? 0) : NO_VALUE,
    points: (t?.points ?? []).map((p) => p.requests),
  };
}

/** Requests per minute as a whole number; `<1` for a trickle. */
const perMinute = (n: number) => (n <= 0 ? "0" : n < 1 ? "<1" : Math.round(n).toLocaleString("en-US"));

/** `v1.9.0` for a bare semver, the release as sent otherwise (a commit, a date). */
const versionText = (r: string) => (/^\d+\.\d+/.test(r) ? `v${r}` : r);

/** HH:MM when the last heartbeat was today, else how long ago. */
function lastSeenSince(iso: string, now: number, tz: string): string {
  const t = Date.parse(iso);
  return now - t < 24 * 3600_000 ? clock(iso, tz) : lastSeenShort(iso, now).replace(" ago", "");
}

/** `1.2k`, `340` — records, rounded. */
function countWords(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Worst first (the statuses' order), then the busiest, then by name. */
export function sortAppRows(rows: readonly AppListRow[]): AppListRow[] {
  const rank = (s: AppStatus) => APP_STATUSES.indexOf(s);
  return [...rows].sort((a, b) => rank(a.status) - rank(b.status) || b.requestsPerMinute - a.requestsPerMinute || a.name.localeCompare(b.name));
}

/** The line over the table: how many apps, then each state that needs someone, with its count. */
export function attentionSummary(rows: readonly AppListRow[]): string {
  const n = (s: AppStatus) => rows.filter((r) => r.status === s).length;
  const parts = [`${rows.length} ${rows.length === 1 ? "app" : "apps"}`];
  const words: [AppStatus, string][] = [
    ["not_reporting", "not reporting"],
    ["rejecting", "rejecting data"],
    ["dropping", "dropping data"],
    ["old_sdk", "on an old SDK"],
  ];
  for (const [s, w] of words) if (n(s) > 0) parts.push(`${n(s)} ${w}`);
  return parts.join(" · ");
}

// ------------------------------------------------------------------ filters in the URL

export interface AppsQuery {
  /** One environment, or "" for every environment. */
  env: string;
  status: AppStatus[];
  sdk: string[];
  q: string;
  /** The archived, merged and deleted apps are shown under the list. */
  archived: boolean;
}

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const list = (v: string | string[] | undefined) => one(v).split(",").map((s) => s.trim()).filter(Boolean);

export function parseAppsQuery(p: Params): AppsQuery {
  return {
    env: one(p.env).slice(0, 64),
    status: list(p.status).filter((s): s is AppStatus => (APP_STATUSES as readonly string[]).includes(s)),
    sdk: list(p.sdk).slice(0, 10),
    q: one(p.q).trim().slice(0, 100),
    archived: one(p.archived) === "1",
  };
}

export function appsHref(project: string, q: Partial<AppsQuery> = {}): string {
  const sp = new URLSearchParams();
  if (q.env) sp.set("env", q.env);
  if (q.status?.length) sp.set("status", q.status.join(","));
  if (q.sdk?.length) sp.set("sdk", q.sdk.join(","));
  if (q.q) sp.set("q", q.q);
  if (q.archived) sp.set("archived", "1");
  const s = sp.toString();
  return `/project/${encodeURIComponent(project)}/apps${s ? `?${s}` : ""}`;
}

/** `values` with `v` added, or taken out when it is in. */
export const toggle = <T extends string>(values: readonly T[], v: T): T[] => (values.includes(v) ? values.filter((x) => x !== v) : [...values, v]);

/** The rows the filters keep: environment (apps that never reported stay), status, SDK and the search. */
export function filterAppRows(rows: readonly AppListRow[], q: AppsQuery): AppListRow[] {
  const needle = q.q.toLowerCase();
  return rows.filter(
    (r) =>
      (!q.env || r.environments.length === 0 || r.environments.includes(q.env)) &&
      (q.status.length === 0 || q.status.includes(r.status)) &&
      (q.sdk.length === 0 || r.sdks.some((s) => q.sdk.includes(s))) &&
      (!needle || `${r.name} ${r.slug}`.toLowerCase().includes(needle)),
  );
}

/** Apps per value of each sidebar section, under the other sections' filters. */
export function appFacets(rows: readonly AppListRow[], q: AppsQuery): { status: Record<AppStatus, number>; sdk: [string, number][]; env: [string, number][] } {
  const status = Object.fromEntries(APP_STATUSES.map((s) => [s, 0])) as Record<AppStatus, number>;
  for (const r of filterAppRows(rows, { ...q, status: [] })) status[r.status]++;
  const sdk = new Map<string, number>();
  for (const r of filterAppRows(rows, { ...q, sdk: [] })) for (const s of r.sdks) sdk.set(s, (sdk.get(s) ?? 0) + 1);
  const env = new Map<string, number>();
  for (const r of filterAppRows(rows, { ...q, env: "" })) for (const e of r.environments) env.set(e, (env.get(e) ?? 0) + 1);
  const byCount = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { status, sdk: byCount(sdk), env: byCount(env) };
}

/** The archived, merged and deleted apps, in words, for the section under the list. */
export function inactiveAppText(app: ManagedApp, tz = "UTC"): string {
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz }) : "");
  if (app.state === "merged") return `Merged into ${app.merged_into_slug ?? "another app"}`;
  if (app.state === "deleted") return app.restorable_until ? `Deleted ${day(app.deleted_at)} · can be restored until ${day(app.restorable_until)}` : `Deleted ${day(app.deleted_at)}`;
  return `Archived ${day(app.archived_at)}`;
}
