// The Apps list (`/project/<project>/apps`, Figma 5.15 "Apps list · step 1"): one row per app that
// says, in words, whether it needs someone now. Apps answers "what is running, and is its data
// reaching us"; requests, errors and latency stay on Traffic and Explore. Pure; safe in Client
// Components.
import { CONNECT_LANGUAGES, FRAMEWORKS } from "./connect";
import type { AppEnvironmentReport, AppTraffic, ManagedApp } from "./identity";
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
  /** Raw facts the attention items explain. */
  live: number;
  rejectedToday: number;
  droppedToday: number;
  dropReason: string;
  /** The oldest outdated SDK version, the latest, and how many instances run an outdated one. */
  outdated: { name: string; version: string; latest: string; instances: number } | null;
  lastSeenAt: string | null;
  firstSeenAt: string | null;
  createdByKey: string | null;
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
    instances: live > 0 ? `${live} running` : known ? "0 running" : NO_VALUE,
    sdk: sdk ? [sdkLabel(sdk.name), sdkVersion].filter(Boolean).join(" ") : NO_VALUE,
    sdks: [...new Set(sdks.map((s) => sdkLabel(s.name)))],
    lastSeen: seen ? lastSeenShort(seen, now).replace("Just now", "just now") : NO_VALUE,
    requestsPerMinute: t?.requests_per_minute ?? 0,
    rpm: hasData ? perMinute(t?.requests_per_minute ?? 0) : NO_VALUE,
    points: (t?.points ?? []).map((p) => p.requests),
    live,
    rejectedToday: today?.rejected ?? 0,
    droppedToday: today?.sdk_dropped ?? 0,
    dropReason: today?.drop_reason ?? "",
    outdated: outdated ? { name: outdated.name, version: outdated.versions?.[0] ?? "", latest: outdated.latest_version, instances: outdated.outdated_instances } : null,
    lastSeenAt: seen ?? null,
    firstSeenAt: app.first_seen_at,
    createdByKey: app.created_by_key_name,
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

// ------------------------------------------------------------------ the URL

export interface AppsQuery {
  /** One environment, or "" for every environment. */
  env: string;
  /** The archived, merged and deleted apps are shown under the list. */
  archived: boolean;
}

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export function parseAppsQuery(p: Params): AppsQuery {
  return { env: one(p.env).slice(0, 64), archived: one(p.archived) === "1" };
}

export function appsHref(project: string, q: Partial<AppsQuery> = {}): string {
  const sp = new URLSearchParams();
  if (q.env) sp.set("env", q.env);
  if (q.archived) sp.set("archived", "1");
  const s = sp.toString();
  return `/project/${encodeURIComponent(project)}/apps${s ? `?${s}` : ""}`;
}

/** The archived, merged and deleted apps, in words, for the section under the list. */
export function inactiveAppText(app: ManagedApp, tz = "UTC"): string {
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz }) : "");
  if (app.state === "merged") return `Merged into ${app.merged_into_slug ?? "another app"}`;
  if (app.state === "deleted") return app.restorable_until ? `Deleted ${day(app.deleted_at)} · can be restored until ${day(app.restorable_until)}` : `Deleted ${day(app.deleted_at)}`;
  return `Archived ${day(app.archived_at)}`;
}

// ------------------------------------------------------------------ the redesigned list (Figma 881:7148)

/** The three groups of the list, in order. */
export type AppGroup = "attention" | "fine" | "waiting";
export const groupOf = (r: AppListRow): AppGroup => (r.status === "waiting" ? "waiting" : r.status === "reporting" ? "fine" : "attention");

/** What fixes an attention item: a page in the app or a docs page. */
export interface AttentionAction {
  label: string;
  href: string;
  external?: boolean;
}

/** One app that needs someone: the problem in plain words, one sentence of why, one action. */
export interface Attention {
  problem: string;
  detail: string;
  action: AttentionAction;
}

/** What the drop reasons mean and what to do about them. */
const DROP_FIX: Record<string, string> = {
  queue_full: "its send queue was full. Raise the queue size or lower the sample rate.",
  queue_bytes: "its send queue hit its memory cap. Raise the queue size or lower the sample rate.",
  retries_exhausted: "sends kept failing until it gave up. Check the network path to ingest.",
  non_retryable: "ingest refused the batches. Check the ingest key and the SDK version.",
};

/** `a, b and c`. */
const and = (xs: readonly string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** Edit distance, small strings only (app slugs): for "a typo of orders-api". */
function distance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}

/** Another app this one's name is probably a typo of (one or two edits away), or null. */
export function typoOf(slug: string, others: readonly string[]): string | null {
  let best: string | null = null;
  let bestD = 3;
  for (const o of others) {
    if (o === slug) continue;
    const d = distance(slug, o);
    if (d < bestD) [best, bestD] = [o, d];
  }
  return best;
}

export interface AttentionLinks {
  /** The app's own page. */
  app: string;
  /** Project settings › SDK setup. */
  sdkSetup: string;
  /** Project settings › Stats. */
  stats: string;
  /** The docs site's root. */
  docs: string;
}

/** The attention item of a row in the attention group (null for the others). */
export function attentionFor(r: AppListRow, links: AttentionLinks, others: readonly string[], now: number, tz = "UTC"): Attention | null {
  const envs = r.environments.length ? and(r.environments) : "every environment";
  const n = (x: number) => x.toLocaleString("en-US");
  switch (r.status) {
    case "not_reporting": {
      const at = r.lastSeenAt ? sinceClock(r.lastSeenAt, now, tz) : "";
      return {
        problem: at ? `Stopped reporting ${at}` : "Stopped reporting",
        detail: `No heartbeat from ${envs} since then. The process may be down, or its ingest key was changed.`,
        action: { label: "Check setup", href: links.sdkSetup },
      };
    }
    case "rejecting":
      return {
        problem: "Refusing data",
        detail: `${n(r.rejectedToday)} ${r.rejectedToday === 1 ? "record was" : "records were"} refused today: the project is over its ingest quota, or the data was invalid. Refused records are not stored.`,
        action: { label: "See usage", href: links.stats },
      };
    case "dropping":
      return {
        problem: "Dropping data",
        detail: `The SDK dropped ${n(r.droppedToday)} ${r.droppedToday === 1 ? "record" : "records"} today: ${DROP_FIX[r.dropReason] ?? "check its delivery stats."}`,
        action: { label: "How to fix", href: `${links.docs}/sdk-reference/delivery#queue-limits-and-the-memory-math`, external: true },
      };
    case "new": {
      const typo = typoOf(r.slug, others);
      const when = r.firstSeenAt ? lastSeenShort(r.firstSeenAt, now).toLowerCase() : "";
      return {
        problem: "New app",
        detail: `An SDK created it${when ? ` ${when}` : ""}${r.createdByKey ? ` with the key ${r.createdByKey}` : ""}. ${typo ? `Keep it, or merge it into ${typo} if the name is a typo.` : "Keep it if it is a real app."}`,
        action: { label: "Review", href: links.app },
      };
    }
    case "old_sdk": {
      const o = r.outdated;
      const lang = o ? sdkLabel(o.name) : "";
      return {
        problem: o && r.live > 0 ? `Old SDK on ${o.instances} of ${r.live} instances` : "Old SDK",
        detail: o ? `${lang} SDK ${o.version} is running; ${o.latest} is the latest.` : "An instance runs an SDK older than the latest.",
        action: { label: "Update guide", href: `${links.docs}/setup-guides/${o?.name === "apilens-java-sdk" ? "spring-mvc" : "other-frameworks"}`, external: true },
      };
    }
    default:
      return null;
  }
}

/** `at 09:12` today, `on Dec 30` before. */
function sinceClock(iso: string, now: number, tz: string): string {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  return day(d) === day(new Date(now))
    ? `at ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz })}`
    : `on ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz })}`;
}

/** The header's line: how many apps, and how many need attention (or that all is well). */
export function listSummary(rows: readonly AppListRow[], project: string): string {
  const active = rows.filter((r) => r.status !== "waiting");
  const need = rows.filter((r) => groupOf(r) === "attention").length;
  const apps = `${rows.length} ${rows.length === 1 ? "app" : "apps"} in ${project}`;
  if (need > 0) return `${apps} · ${need} ${need === 1 ? "needs" : "need"} attention`;
  return active.length ? `${apps} · all reporting, no data lost today` : apps;
}

/** `fastapi` → `FastAPI`; a framework the wizard doesn't list keeps its name, capitalised. */
export function frameworkName(id: string): string {
  const f = id.trim().toLowerCase();
  const known = FRAMEWORKS.find((o) => f === o.id || f.startsWith(`${o.id}-`))?.label;
  return known ?? id.trim().charAt(0).toUpperCase() + id.trim().slice(1);
}

/** The newest report, by when it arrived. */
function newest(reports: readonly AppEnvironmentReport[]): AppEnvironmentReport | undefined {
  let best: AppEnvironmentReport | undefined;
  for (const r of reports) if (!best || (Date.parse(r.received_at) || 0) > (Date.parse(best.received_at) || 0)) best = r;
  return best;
}

/**
 * An app's identity line and mark: `FastAPI · Python SDK 0.6.1` and the framework's logo (the
 * language's when the framework has none, null for the code icon).
 */
export function appStack(r: AppListRow, reports: readonly AppEnvironmentReport[] | null): { text: string; logo: string | null } {
  const rep = reports ? newest(reports) : undefined;
  const fw = rep?.framework ? FRAMEWORKS.find((o) => rep.framework.toLowerCase() === o.id || rep.framework.toLowerCase().startsWith(`${o.id}-`)) : undefined;
  const lang = r.sdks[0] ?? "";
  const langLogo = CONNECT_LANGUAGES.find((l) => l.label === lang)?.logo ?? null;
  const sdk = r.sdk !== NO_VALUE ? r.sdk.replace(lang, `${lang} SDK`).trim() : "";
  const text = [rep?.framework ? frameworkName(rep.framework) : "", sdk].filter(Boolean).join(" · ");
  return { text, logo: fw?.logo ?? langLogo };
}
