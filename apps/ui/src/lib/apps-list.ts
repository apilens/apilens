// The Apps list (`/project/<project>/apps`, Figma 5.15 "Apps list · step 1"): one row per app that
// says, in words, whether it needs someone now. Apps answers "what is running, and is its data
// reaching us"; requests, errors and latency stay on Traffic and Explore. Pure; safe in Client
// Components.
import { REJECTION_REASON } from "./app-manage";
import { CONNECT_LANGUAGES, FRAMEWORKS } from "./connect";
import type { AppEnvironmentReport, AppIngestToday, AppRejectionReason, AppTraffic, ManagedApp } from "./identity";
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
  shutdown: "lost at shutdown",
  span_cap: "too many spans",
  unencodable: "records it couldn't encode",
  app_rejected: "app name refused",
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
  /** Records refused today that someone should fix: inbound filters and our own storage faults left out. */
  rejectedToday: number;
  /** The reason behind most of them (`records_per_minute`, `invalid`, an app refusal code), or "". */
  rejectReason: string;
  /** Environments that stopped reporting while the app was running there (empty when it all stopped or runs fine). */
  silentEnvironments: string[];
  /** Whether /traffic/apps answered for this app, and whether it had today's ingest counters. */
  known: boolean;
  ingestKnown: boolean;
  droppedToday: number;
  dropReason: string;
  /** The oldest outdated SDK version, the latest, and how many instances run an outdated one. */
  outdated: { name: string; version: string; latest: string; instances: number } | null;
  lastSeenAt: string | null;
  firstSeenAt: string | null;
  createdByKey: string | null;
}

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
  const refused = refusedOf(today);
  const quiet = (e: { status: string }) => e.status === "stale" || e.status === "silent";
  // Requests after the last heartbeat mean data still arrives, whatever the heartbeats say (heartbeats off or refused).
  const arriving = Boolean(rep?.last_seen_at && (t?.points ?? []).some((p) => p.requests > 0 && Date.parse(p.ts) > Date.parse(rep.last_seen_at ?? "")));
  const allQuiet = Boolean(rep && quiet(rep) && rep.last_seen_at && !arriving);
  const silentEnvs = rep && !quiet(rep) ? (rep.environments ?? []).filter(quiet) : [];
  const smallShutdownDrop = today?.drop_reason === "shutdown" && today.sdk_dropped < 100;

  let status: AppStatus;
  let statusText: string;
  if (!hasData) {
    status = "waiting";
    statusText = STATUS_LABEL.waiting;
  } else if (allQuiet && rep?.last_seen_at) {
    status = "not_reporting";
    statusText = `Not reporting since ${sinceWords(rep.last_seen_at, now, tz)}`;
  } else if (silentEnvs.length) {
    status = "not_reporting";
    const last = silentEnvs.reduce((a, e) => (e.last_seen_at > a ? e.last_seen_at : a), "");
    statusText = `Not reporting in ${and(silentEnvs.map((e) => e.environment))} since ${sinceWords(last, now, tz)}`;
  } else if (refused.records > 0) {
    status = "rejecting";
    statusText = `Rejecting data · ${countWords(refused.records)} refused today`;
  } else if (today && today.sdk_dropped > 0 && !smallShutdownDrop) {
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
    rejectedToday: refused.records,
    rejectReason: refused.reason,
    silentEnvironments: allQuiet ? [] : silentEnvs.map((e) => e.environment),
    known: Boolean(t),
    ingestKnown: Boolean(today),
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

/** `09:12` when it was today in the viewer's zone, else `Dec 30`. */
function sinceWords(iso: string, now: number, tz: string): string {
  return sinceClock(iso, now, tz).replace(/^(at|on) /, "");
}

/** Reasons the edge refuses records that nobody needs to fix: inbound filters drop on purpose, and our own storage faults are retried by the SDK. */
const notAProblem = (reason: string) => reason.startsWith("filtered_") || reason === "storage_unavailable";

/**
 * Today's refused records someone should act on, and the reason behind most of them. Without a
 * breakdown (counters kept before reasons were) every refusal but the filtered ones counts, reason "".
 */
export function refusedOf(today: AppIngestToday | undefined): { records: number; reason: string } {
  if (!today || today.rejected <= 0) return { records: 0, reason: "" };
  const by = (today.rejected_by_reason ?? []).filter((r) => r.records > 0);
  if (!by.length) return { records: Math.max(0, today.rejected - (today.filtered ?? 0)), reason: "" };
  const real = by.filter((r) => !notAProblem(r.reason));
  const records = real.reduce((n, r) => n + r.records, 0);
  const top = real.reduce<{ reason: string; records: number } | null>((a, r) => (!a || r.records > a.records ? r : a), null);
  return { records, reason: top?.reason ?? "" };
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
  shutdown: "the process exited before its queue was sent. Give it time to flush on shutdown.",
  span_cap: "requests had more spans than the per-request cap.",
  unencodable: "records held values it couldn't encode.",
  app_rejected: "ingest refused the app name. Check the key's apps.",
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
  /** Project settings › Stats, on this app's ingest health. */
  stats: string;
  /** The docs site's root. */
  docs: string;
  /** The docs path of the app's framework guide (`/setup-guides/fastapi`), when known. */
  guide?: string;
}

/** Ingest limit reasons in plain words. */
const LIMIT_WORDS: Record<string, string> = {
  records_per_minute: "the project's records-per-minute limit",
  bytes_per_day: "the project's daily data limit",
  key_records_per_minute: "its ingest key's records-per-minute limit",
  ip_records_per_minute: "the per-address records-per-minute limit",
};

/** Why records were refused, in one sentence after "N records were refused today". */
function refusalWhy(reason: string): { why: string; fix: "usage" | "setup" } {
  if (LIMIT_WORDS[reason]) return { why: `: the app hit ${LIMIT_WORDS[reason]}. The SDK retries refused batches, so some may still arrive, and each retry counts again.`, fix: "usage" };
  if (reason === "invalid") return { why: " as invalid: bad ids, timestamps or fields.", fix: "usage" };
  if (reason === "environment_not_allowed") return { why: ": the ingest key isn't allowed to send from that environment.", fix: "setup" };
  const app = REJECTION_REASON[reason as AppRejectionReason];
  if (app) return { why: `: ${app.label}.`, fix: "setup" };
  return { why: ". Usage shows why.", fix: "usage" };
}

/** The delivery docs section for each drop reason. */
const DROP_ANCHOR: Record<string, string> = {
  queue_full: "queue-limits-and-the-memory-math",
  queue_bytes: "queue-limits-and-the-memory-math",
  retries_exhausted: "retries",
  non_retryable: "retries",
  shutdown: "shutdown",
};

/** How each SDK is upgraded. */
const UPGRADE: Record<string, string> = {
  apilenss: "pip install -U apilenss",
  "apilens-js-sdk": "npm install apilens-js-sdk@latest",
};

/** The attention item of a row in the attention group (null for the others). */
export function attentionFor(r: AppListRow, links: AttentionLinks, others: readonly string[], now: number, tz = "UTC"): Attention | null {
  const envs = r.environments.length ? and(r.environments) : "every environment";
  const n = (x: number) => x.toLocaleString("en-US");
  switch (r.status) {
    case "not_reporting": {
      const some = r.silentEnvironments.length > 0;
      const at = r.lastSeenAt && !some ? sinceClock(r.lastSeenAt, now, tz) : "";
      return {
        problem: some ? `Stopped reporting in ${and(r.silentEnvironments)}` : at ? `Stopped reporting ${at}` : "Stopped reporting",
        detail: some
          ? `No heartbeat from ${and(r.silentEnvironments)} in the last 2 minutes, while other environments still report. The process there may be down.`
          : `No heartbeat or request from ${envs} since then. The process may be down, or its ingest key was changed.`,
        action: { label: "Check setup", href: links.sdkSetup },
      };
    }
    case "rejecting": {
      const { why, fix } = refusalWhy(r.rejectReason);
      return {
        problem: "Refusing data",
        detail: `${n(r.rejectedToday)} ${r.rejectedToday === 1 ? "record was" : "records were"} refused today${why}`,
        action: fix === "usage" ? { label: "See usage", href: links.stats } : { label: "Check setup", href: links.sdkSetup },
      };
    }
    case "dropping":
      return {
        problem: "Dropping data",
        detail: `The SDK dropped ${n(r.droppedToday)} ${r.droppedToday === 1 ? "record" : "records"} today, most because ${DROP_FIX[r.dropReason] ?? "of the reason its delivery stats name."}`,
        action: { label: "How to fix", href: `${links.docs}/sdk-reference/delivery#${DROP_ANCHOR[r.dropReason] ?? "stats"}`, external: true },
      };
    case "new": {
      const typo = typoOf(r.slug, others);
      const when = r.firstSeenAt ? lastSeenShort(r.firstSeenAt, now).toLowerCase() : "";
      return {
        problem: "New app",
        detail: `An SDK created it${when ? ` ${when}` : ""}${r.createdByKey ? ` with the key ${r.createdByKey}` : ""}. ${typo ? `It looks like a typo of ${typo}: archive it if so, or keep it.` : "Keep it if it is a real app."}`,
        action: { label: "Review", href: links.app },
      };
    }
    case "old_sdk": {
      const o = r.outdated;
      const lang = o ? sdkLabel(o.name) : "";
      const cmd = o ? UPGRADE[o.name] : undefined;
      const guide = links.guide ?? (o?.name === "apilens-java-sdk" ? "/setup-guides/spring-mvc" : o?.name === "apilens-js-sdk" ? "/setup-guides/express" : "/setup-guides/fastapi");
      return {
        problem: o && r.live > 0 ? `Old SDK on ${o.instances} of ${r.live} running ${r.live === 1 ? "instance" : "instances"}` : "Old SDK",
        detail: o ? `${lang} SDK ${o.version} is running; ${o.latest} is the latest.${cmd ? ` Update with ${cmd}.` : ` Raise the ${o.name} version to ${o.latest}.`}` : "An instance runs an SDK older than the latest.",
        action: { label: "Setup guide", href: `${links.docs}${guide}`, external: true },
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

/**
 * The header's line: how many apps, and how many need attention. All is well is said only when it
 * is known: every active app's reporting state was read, and its ingest counters for "no data lost".
 */
export function listSummary(rows: readonly AppListRow[], project: string): string {
  const active = rows.filter((r) => r.status !== "waiting");
  const need = rows.filter((r) => groupOf(r) === "attention").length;
  const apps = `${rows.length} ${rows.length === 1 ? "app" : "apps"} in ${project}`;
  if (need > 0) return `${apps} · ${need} ${need === 1 ? "needs" : "need"} attention`;
  if (!active.length || !active.every((r) => r.known)) return apps;
  return active.every((r) => r.ingestKnown) ? `${apps} · all reporting, no data lost today` : `${apps} · all reporting`;
}

/** The framework's docs guide for an app, from what its SDK reported (`/setup-guides/fastapi`), or undefined. */
export function guideFor(framework: string | undefined): string | undefined {
  const f = framework?.trim().toLowerCase() ?? "";
  const id = FRAMEWORKS.find((o) => f === o.id || f.startsWith(`${o.id}-`))?.id;
  if (!id) return undefined;
  return `/setup-guides/${id === "spring" ? "spring-mvc" : id}`;
}

/** The wizard for an app still waiting for data: the framework step with its name filled in (blank for the default app). */
export function finishSetupHref(connect: string, r: { slug: string; isDefault: boolean }): string {
  return r.isDefault ? connect : `${connect}?step=framework&app=${encodeURIComponent(r.slug)}`;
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
