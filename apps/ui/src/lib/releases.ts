// Releases (ADR 0026, Figma 5.5 Releases): the list, a release's page and the markers other charts
// draw for them. Pure helpers, so the URL state, the thresholds and every sentence are unit-tested
// (releases.test.ts). Safe in Client Components.
import { ERROR_RATE_STEP_PP, P95_STEP_MS, P95_STEP_RATIO, rangeCovering, shortCommit } from "./changes";
import { formatCount } from "./first-data";
import type {
  QueryRange,
  ReleaseCommit,
  ReleaseDetail,
  ReleaseEndpoint,
  ReleaseEndpointSide,
  ReleaseEnvironment,
  ReleaseHealth,
  ReleaseIssueKind,
  ReleaseMetrics,
  ReleaseOrdering,
  ReleaseStage,
  ReleaseSummary,
} from "./identity";
import { projectHref } from "./routes";
import { zoned } from "./time-zone";
import { formatLatency } from "./traffic";

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUS = "−";

// Ranges ---------------------------------------------------------------------------------------

/** The ranges the pages offer: the ones the traffic chart under the list can draw too. */
export const RELEASE_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
export const RANGE_TEXT: Record<QueryRange, string> = { "1h": "Last hour", "6h": "Last 6 hours", "24h": "Last 24 hours", "7d": "Last 7 days" };
/** The list's range when the URL names none (Figma RL1: "Last 7 days"). */
export const DEFAULT_LIST_RANGE: QueryRange = "7d";
/** How many releases one page of the list shows. */
export const RELEASES_PAGE = 25;
const RANGE_MS: Record<QueryRange, number> = { "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000, "7d": 604_800_000 };
const rangeOf = (v: string | undefined): QueryRange | null => ((RELEASE_RANGES as readonly string[]).includes(v ?? "") ? (v as QueryRange) : null);

/** Plain words for a range in a sentence: "last 7 days". */
export const rangeWords = (r: QueryRange) => RANGE_TEXT[r].toLowerCase();

// Labels ---------------------------------------------------------------------------------------

export const STAGE_LABEL: Record<ReleaseStage, string> = { low_adoption: "Low adoption", adopted: "Adopted", replaced: "Replaced" };
export const HEALTH_LABEL: Record<ReleaseHealth, string> = { unknown: "Unknown", healthy: "Healthy", watch: "Watch", faulty: "Faulty" };

/** Requests a release must serve before its health is judged (ADR 0026 `min_requests`). */
export const MIN_HEALTH_REQUESTS = 200;

// The list's URL ---------------------------------------------------------------------------------

export interface ReleasesQuery {
  /** An app's id; empty for every app. */
  app: string;
  /** An environment; empty for every environment. */
  env: string;
  range: QueryRange;
  /** `next_cursor` of the page before; empty for the first page. */
  cursor: string;
}

/**
 * Reads `?app=&env=&range=&cursor=`. Without `env` the list opens on `defaultEnv` (production,
 * as Traffic does); `env=all` is every environment.
 */
export function parseReleasesQuery(params: Params, defaultEnv = ""): ReleasesQuery {
  const app = (one(params.app) ?? "").trim();
  const rawEnv = one(params.env);
  const env = rawEnv === undefined ? defaultEnv : rawEnv === "all" ? "" : rawEnv.trim().slice(0, 64);
  const cursor = (one(params.cursor) ?? "").trim();
  return {
    app: UUID_RE.test(app) ? app.toLowerCase() : "",
    env,
    range: rangeOf(one(params.range)) ?? DEFAULT_LIST_RANGE,
    cursor: /^[A-Za-z0-9_-]{1,64}$/.test(cursor) ? cursor : "",
  };
}

/** `/project/<project>/releases` with the list's scope; a changed scope starts again at page one. */
export function releasesHref(project: string, q: Partial<ReleasesQuery> = {}, patch: Partial<ReleasesQuery> = {}): string {
  const s = { ...q, ...patch };
  const scopeChanged = Object.keys(patch).some((k) => k !== "cursor");
  const p = new URLSearchParams();
  if (s.app) p.set("app", s.app);
  if (s.env !== undefined) p.set("env", s.env || "all");
  if (s.range && s.range !== DEFAULT_LIST_RANGE) p.set("range", s.range);
  if (s.cursor && !scopeChanged) p.set("cursor", s.cursor);
  const qs = p.toString();
  return `${projectHref(project, "releases")}${qs ? `?${qs}` : ""}`;
}

/** The environment the list opens on: production when the project has it, else every one. */
export function defaultReleaseEnv(environments: readonly string[]): string {
  return environments.includes("production") ? "production" : "";
}

// A release's URL ------------------------------------------------------------------------------

export const RELEASE_TABS = [
  { id: "overview", label: "Overview" },
  { id: "endpoints", label: "Endpoints" },
  { id: "issues", label: "Issues" },
  { id: "commits", label: "Commits" },
  { id: "deploys", label: "Deploys" },
] as const;
export type ReleaseTab = (typeof RELEASE_TABS)[number]["id"];
export const releaseTabId = (tab: ReleaseTab) => `rel-tab-${tab}`;
export const RELEASE_TABPANEL_ID = "rel-tabpanel";

export const ISSUE_KINDS: readonly { id: ReleaseIssueKind; label: string }[] = [
  { id: "new", label: "New" },
  { id: "regressed", label: "Regressed" },
  { id: "resolved", label: "Resolved in this release" },
  { id: "all", label: "All" },
];

export interface ReleaseQuery {
  tab: ReleaseTab;
  /** The environment; empty for the one that saw the release last. */
  env: string;
  /** Null: "Since deploy", the smallest range that reaches back to its first deploy. */
  range: QueryRange | null;
  /** The Issues tab's list. */
  kind: ReleaseIssueKind;
  /** The Endpoints tab shows the endpoints with no change too. */
  all: boolean;
  /** The Commits tab's page. */
  cursor: string;
}

/** Reads `?tab=&env=&range=&kind=&all=&cursor=` of a release's page. */
export function parseReleaseQuery(params: Params): ReleaseQuery {
  const tab = one(params.tab);
  const kind = one(params.kind);
  const cursor = (one(params.cursor) ?? "").trim();
  return {
    tab: RELEASE_TABS.some((t) => t.id === tab) ? (tab as ReleaseTab) : "overview",
    env: (one(params.env) ?? "").trim().slice(0, 64),
    range: rangeOf(one(params.range)),
    kind: ISSUE_KINDS.some((k) => k.id === kind) ? (kind as ReleaseIssueKind) : "new",
    all: one(params.all) === "1",
    cursor: /^[A-Za-z0-9_-]{1,64}$/.test(cursor) ? cursor : "",
  };
}

/** A release's page: the Overview is its plain URL; the environment and range carry across tabs. */
export function releaseHref(project: string, id: string, q: Partial<ReleaseQuery> = {}): string {
  const p = new URLSearchParams();
  if (q.tab && q.tab !== "overview") p.set("tab", q.tab);
  if (q.env) p.set("env", q.env);
  if (q.range) p.set("range", q.range);
  if (q.tab === "issues" && q.kind && q.kind !== "new") p.set("kind", q.kind);
  if (q.tab === "endpoints" && q.all) p.set("all", "1");
  if (q.tab === "commits" && q.cursor) p.set("cursor", q.cursor);
  const qs = p.toString();
  return `${projectHref(project, "releases", encodeURIComponent(id))}${qs ? `?${qs}` : ""}`;
}

/**
 * The range a release's page reads when the URL names none ("Since deploy"): the smallest range
 * ending now that reaches back to the release's first deploy (or first data) in the environment.
 */
export function sinceDeployRange(env: ReleaseEnvironment | undefined, now: number): QueryRange {
  const at = env ? Date.parse(markerAt(env)) : Number.NaN;
  if (Number.isNaN(at)) return "24h";
  // A little before the deploy too, so the chart shows the release coming in.
  return rangeCovering(at - Math.max(10 * 60_000, (now - at) / 4), now);
}

// Environments and markers -----------------------------------------------------------------------

/** The release in one environment; the one that saw it last when `env` is empty. */
export function releaseEnv(r: Pick<ReleaseSummary, "environments">, env: string): ReleaseEnvironment | undefined {
  const envs = r.environments ?? [];
  if (env) return envs.find((e) => e.name === env);
  return [...envs].sort((a, b) => Date.parse(b.last_seen) - Date.parse(a.last_seen))[0];
}

/** When a release reached an environment: its first deploy there, else the first data naming it. */
export function markerAt(e: Pick<ReleaseEnvironment, "first_deploy_at" | "first_seen">): string {
  return e.first_deploy_at ?? e.first_seen;
}

export interface ReleaseMarker {
  id: string;
  version: string;
  /** ISO instant. */
  at: string;
}

/**
 * The release markers a chart over [fromMs, toMs) draws: one per release, when it reached `env`
 * (its earliest environment when `env` is empty), oldest first.
 */
export function releaseMarkers(releases: readonly Pick<ReleaseSummary, "id" | "version" | "environments">[], env: string, fromMs: number, toMs: number): ReleaseMarker[] {
  const out: ReleaseMarker[] = [];
  for (const r of releases) {
    const envs = (r.environments ?? []).filter((e) => !env || e.name === env);
    if (envs.length === 0) continue;
    const at = envs.map(markerAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const t = Date.parse(at);
    if (Number.isNaN(t) || t < fromMs || t >= toMs) continue;
    out.push({ id: r.id, version: r.version, at });
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The x of an instant on a plot `w` wide that runs from `fromMs` to `toMs`. */
export function markerX(at: string, fromMs: number, toMs: number, w: number): number | null {
  const t = Date.parse(at);
  if (Number.isNaN(t) || toMs <= fromMs || t < fromMs || t > toMs) return null;
  return ((t - fromMs) / (toMs - fromMs)) * w;
}

// Numbers --------------------------------------------------------------------------------------

/** A rate as the tiles and rows read it: one decimal, `95.8%`, `0.1%`, `0.0%`, `100%`. */
export function pct(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0.0%";
  const v = rate * 100;
  if (v >= 100) return "100%";
  if (v < 0.05) return "<0.1%";
  if (v > 99.95) return ">99.9%";
  return `${v.toFixed(1)}%`;
}

/** A count the way the tiles shorten it: `61.2k`, `1.4M`, `842`. */
export function compact(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return formatCount(Math.max(0, Math.round(n || 0)));
  if (n < 1_000_000) return `${Number((n / 1000).toFixed(1))}k`;
  return `${Number((n / 1_000_000).toFixed(1))}M`;
}

/** A sha as people read it (first seven characters), empty stays empty. */
export const shortSha = (sha: string) => (sha ? shortCommit(sha) : "");

/** `Dec 14, 03:02` in `tz`. */
export function formatWhen(iso: string | null | undefined, tz: string): string {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return "";
  return `${zoned("en-US", { month: "short", day: "numeric" }, tz).format(t)}, ${zoned("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }, tz).format(t)}`;
}

// The list's tiles -------------------------------------------------------------------------------

export interface ListStats {
  /** Releases seen in the scope's environment within the range. */
  inRange: number;
  /** The release that serves the most requests now, when one is adopted. */
  adopted: { version: string; adoption: number } | null;
  /** Releases the bad-release check called faulty, newest first. */
  faulty: { version: string; incidentId: string | null }[];
}

/** The list's three tiles from the releases it read. */
export function listStats(releases: readonly ReleaseSummary[], env: string, range: QueryRange, now: number): ListStats {
  const since = now - RANGE_MS[range];
  let inRange = 0;
  let adopted: ListStats["adopted"] = null;
  const faulty: ListStats["faulty"] = [];
  for (const r of releases) {
    const e = releaseEnv(r, env);
    if (!e) continue;
    if (Date.parse(e.last_seen) >= since) inRange++;
    if (e.stage === "adopted" && (!adopted || e.adoption > adopted.adoption)) adopted = { version: r.version, adoption: e.adoption };
    if (e.health === "faulty") faulty.push({ version: r.version, incidentId: e.incident_id });
  }
  return { inRange, adopted, faulty };
}

/** What a list or the footnote calls the scope: "checkout-api in production", "every app". */
export function scopeWords(appName: string, env: string): string {
  return `${appName || "every app"}${env ? ` in ${env}` : ""}`;
}

// A release's tiles ------------------------------------------------------------------------------

export type Tone = "worse" | "plain";

export interface Tile {
  label: string;
  value: string;
  sub: string;
  tone: Tone;
}

/** Whether a release's metrics are still too few to judge (RL10 "Not enough traffic"). */
export function tooFewToJudge(env: ReleaseEnvironment | undefined, current: ReleaseMetrics | null): boolean {
  if (!current) return true;
  return (env?.health ?? "unknown") === "unknown" && current.requests < MIN_HEALTH_REQUESTS;
}

/**
 * The five tiles of a release against the release before it over the same length of traffic
 * (Figma RL2): error-free requests, 5xx rate, p95, requests, new issues. A tile is "worse" (red)
 * when it moved past the same steps Deploys used: half a point of error rate, p95 up 10% and 5 ms,
 * any new issue the previous release did not have.
 */
export function releaseTiles(d: Pick<ReleaseDetail, "current" | "previous">): Tile[] {
  const cur = d.current?.metrics;
  const prev = d.previous?.metrics ?? null;
  const pv = d.previous?.version ?? "";
  const has = (m: ReleaseMetrics | null | undefined): m is ReleaseMetrics => !!m && m.requests > 0;
  const none = "no earlier release to compare";
  if (!cur) return [];
  const ef = cur.error_free_rate;
  const tiles: Tile[] = [
    {
      label: "Error-free requests",
      value: has(cur) ? pct(ef) : "—",
      sub: has(prev) ? `was ${pct(prev.error_free_rate)} in ${pv}` : none,
      tone: has(prev) && has(cur) && (prev.error_free_rate - ef) * 100 >= ERROR_RATE_STEP_PP ? "worse" : "plain",
    },
    {
      label: "5xx rate",
      value: has(cur) ? pct(cur.server_error_rate) : "—",
      sub: has(prev) ? `was ${pct(prev.server_error_rate)}` : none,
      tone: has(prev) && has(cur) && (cur.server_error_rate - prev.server_error_rate) * 100 >= ERROR_RATE_STEP_PP ? "worse" : "plain",
    },
    {
      label: "p95",
      value: has(cur) ? formatLatency(cur.p95_ms) : "—",
      sub: has(prev) ? `was ${formatLatency(prev.p95_ms)}` : none,
      tone: has(prev) && has(cur) && p95Worse(prev.p95_ms, cur.p95_ms) ? "worse" : "plain",
    },
    {
      label: "Requests",
      value: compact(cur.requests),
      sub: prev ? `${compact(prev.requests)} in ${pv}, same length` : none,
      tone: "plain",
    },
    {
      label: "New issues",
      value: formatCount(cur.new_issues),
      sub: prev ? (prev.new_issues === 0 ? `none in ${pv}` : `${formatCount(prev.new_issues)} in ${pv}`) : none,
      tone: prev && cur.new_issues > prev.new_issues ? "worse" : "plain",
    },
  ];
  return tiles;
}

const p95Worse = (before: number, after: number) => before > 0 && after - before >= P95_STEP_MS && (after - before) / before >= P95_STEP_RATIO;

/**
 * The tiles while a release has served too few requests to judge (Figma RL10): the rates as
 * dashes with how far it has to go, and its share of the app's requests.
 */
export function waitingTiles(current: ReleaseMetrics | null, env: ReleaseEnvironment | undefined, previousVersion: string): Tile[] {
  const has = current?.requests ?? 0;
  const need = `needs ${MIN_HEALTH_REQUESTS} requests, has ${formatCount(has)}`;
  return [
    { label: "Error-free requests", value: "—", sub: need, tone: "plain" },
    { label: "5xx rate", value: "—", sub: need, tone: "plain" },
    { label: "p95", value: "—", sub: need, tone: "plain" },
    {
      label: "Share of requests",
      value: pct(env?.adoption ?? 0),
      sub: previousVersion ? `${previousVersion} serves the rest` : "of the app's requests",
      tone: "plain",
    },
  ];
}

/** The note under the waiting tiles. */
export function waitingNote(previousVersion: string): string {
  const against = previousVersion ? `, compared with ${previousVersion} over the same amount` : "";
  return `Health shows after ${MIN_HEALTH_REQUESTS} requests or 15 minutes of traffic${against}. Until then it reads Unknown.`;
}

/**
 * The faulty banner's sentence (Figma RL2): the signal that moved most, as "5xx rose from 0.1% to
 * 4.2% after v2.41.1", then the incident when there is one. Empty when nothing can be said.
 */
export function faultySentence(d: Pick<ReleaseDetail, "release" | "current" | "previous">, incident: { reference: string; at: string } | null): string {
  const cur = d.current?.metrics;
  const prev = d.previous?.metrics;
  const v = d.release.version;
  let what = "";
  if (cur && prev && prev.requests > 0) {
    if ((cur.server_error_rate - prev.server_error_rate) * 100 >= ERROR_RATE_STEP_PP) what = `5xx rose from ${pct(prev.server_error_rate)} to ${pct(cur.server_error_rate)} after ${v}`;
    else if ((prev.error_free_rate - cur.error_free_rate) * 100 >= ERROR_RATE_STEP_PP) what = `Error-free requests fell from ${pct(prev.error_free_rate)} to ${pct(cur.error_free_rate)} after ${v}`;
    else if (cur.new_issues > prev.new_issues) what = `${cur.new_issues} new ${cur.new_issues === 1 ? "issue" : "issues"} after ${v}`;
    else if (p95Worse(prev.p95_ms, cur.p95_ms)) what = `p95 rose from ${formatLatency(prev.p95_ms)} to ${formatLatency(cur.p95_ms)} after ${v}`;
  }
  if (!what) what = `${v} looks faulty`;
  return incident ? `${what} · Incident ${incident.reference} opened at ${incident.at}` : what;
}

/** The meta line under a release's title (Figma RL2). */
export function releaseMeta(
  r: ReleaseSummary,
  o: { appName: string; env: ReleaseEnvironment | undefined; tz: string; authors: number; previousVersion: string },
): string[] {
  const out: string[] = [];
  if (o.appName) out.push(o.appName);
  if (o.env) out.push(o.env.name);
  if (r.commit) out.push(`commit ${shortSha(r.commit)}`);
  if (o.env?.first_deploy_at) out.push(`deployed ${formatWhen(o.env.first_deploy_at, o.tz)}${r.source === "api" ? " by CI" : ""}`);
  else if (o.env) out.push(`first seen ${formatWhen(o.env.first_seen, o.tz)}`);
  if (r.commit_count > 0) out.push(`${r.commit_count} ${r.commit_count === 1 ? "commit" : "commits"}${o.authors > 0 ? ` by ${o.authors} ${o.authors === 1 ? "author" : "authors"}` : ""}`);
  if (o.previousVersion) out.push(`previous release ${o.previousVersion}`);
  return out;
}

// Endpoints ------------------------------------------------------------------------------------

export interface Change {
  text: string;
  worse: boolean;
}

const signed = (n: number, digits: number) => {
  const abs = Math.abs(n).toFixed(digits);
  if (Number(abs) === 0) return (0).toFixed(digits);
  return `${n > 0 ? "+" : MINUS}${abs}`;
};

/** One side's error rate in the table, or a dash when that release did not serve it. */
export const sideRate = (s: ReleaseEndpointSide) => (s.requests > 0 ? pct(s.error_rate) : "–");
/** One side's p95 in the table, or a dash when that release did not serve it. */
export const sideP95 = (s: ReleaseEndpointSide) => (s.requests > 0 ? formatLatency(s.p95_ms) : "–");

/** The error-rate change of one endpoint, in points: `+6.7 pts` (worse past half a point), `New`, `Gone`. */
export function errorChange(e: ReleaseEndpoint): Change {
  if (e.change === "new") return { text: "New", worse: false };
  if (e.change === "gone") return { text: "Gone", worse: false };
  const pp = (e.after.error_rate - e.before.error_rate) * 100;
  return { text: `${signed(pp, 1)} pts`, worse: pp >= ERROR_RATE_STEP_PP };
}

/** The p95 change of one endpoint: `+210 ms`, `+1.66 s`, `−24 ms`; worse past 10% and 5 ms. */
export function p95Change(e: ReleaseEndpoint): Change {
  if (e.change === "new") return { text: "New", worse: false };
  if (e.change === "gone") return { text: "Gone", worse: false };
  const ms = e.after.p95_ms - e.before.p95_ms;
  const abs = Math.abs(ms);
  const text = abs >= 1000 ? `${signed(ms / 1000, 2)} s` : `${signed(Math.round(ms), 0)} ms`;
  return { text, worse: p95Worse(e.before.p95_ms, e.after.p95_ms) };
}

/** Whether an endpoint moved at all (a row "with no change" can be folded away). */
export function endpointMoved(e: ReleaseEndpoint): boolean {
  if (e.change !== "compared") return true;
  const pp = Math.abs(e.after.error_rate - e.before.error_rate) * 100;
  const ms = Math.abs(e.after.p95_ms - e.before.p95_ms);
  return pp >= 0.05 || ms >= P95_STEP_MS;
}

/** The fewest rows the Endpoints tab shows before it folds endpoints with no change away. */
export const ENDPOINTS_SHOWN = 10;

/**
 * The Endpoints tab's rows, in the API's order (worst first, then new, then gone): every endpoint
 * that moved, topped up to ENDPOINTS_SHOWN with ones that did not; the rest are `folded` unless `all`.
 */
export function endpointRows(endpoints: readonly ReleaseEndpoint[], all: boolean): { rows: ReleaseEndpoint[]; folded: number } {
  if (all) return { rows: [...endpoints], folded: 0 };
  const moved = endpoints.filter(endpointMoved).length;
  let room = Math.max(0, ENDPOINTS_SHOWN - moved);
  const rows = endpoints.filter((e) => {
    if (endpointMoved(e)) return true;
    if (room <= 0) return false;
    room--;
    return true;
  });
  return { rows, folded: endpoints.length - rows.length };
}

// Commits --------------------------------------------------------------------------------------

/** How many people wrote the commits (by email, else name). */
export function authorCount(commits: readonly Pick<ReleaseCommit, "author_email" | "author_name">[]): number {
  return new Set(commits.map((c) => (c.author_email || c.author_name).toLowerCase()).filter(Boolean)).size;
}

/** The Commits tab's lead: "6 commits from 7be20f1 (v2.41.0) to a41c9e2 · sent by CI". */
export function commitsLead(total: number, r: Pick<ReleaseSummary, "commit" | "previous_commit">, previousVersion: string): string {
  const n = `${formatCount(total)} ${total === 1 ? "commit" : "commits"}`;
  const from = r.previous_commit ? ` from ${shortSha(r.previous_commit)}${previousVersion ? ` (${previousVersion})` : ""}` : "";
  const to = r.commit ? ` to ${shortSha(r.commit)}` : "";
  return `${n}${from}${to} · sent by CI`;
}

/** `2 files`, `1 file`. */
export const filesText = (n: number) => `${formatCount(n)} ${n === 1 ? "file" : "files"}`;

/** The first line of a commit message. */
export const subject = (message: string) => message.split("\n")[0].trim();

/** A short author name for the row: the name, else the email's local part. */
export const authorText = (c: Pick<ReleaseCommit, "author_name" | "author_email">) => c.author_name || c.author_email.split("@")[0] || "";

// Charts ---------------------------------------------------------------------------------------

export type BarKind = "none" | "before" | "after" | "above";

/**
 * How the 5xx chart colours each bucket (Figma RL2): `before` the release reached the environment,
 * `above` the previous release's 5xx rate after it (red), `after` otherwise; `none` without requests.
 */
export function serverBarKinds(points: readonly { ts: string; requests: number; server_errors: number }[], releasedAt: string, previousRate: number | null): BarKind[] {
  const at = Date.parse(releasedAt);
  return points.map((p) => {
    if (p.requests <= 0) return "none";
    if (!Number.isNaN(at) && Date.parse(p.ts) < at) return "before";
    const rate = p.server_errors / p.requests;
    if (previousRate !== null && (rate - previousRate) * 100 >= ERROR_RATE_STEP_PP) return "above";
    return "after";
  });
}

/** A 1..1000 plot's top for a set of rates: the next round percentage above the largest. */
export function rateTop(rates: readonly number[]): number {
  const max = Math.max(0, ...rates.filter(Number.isFinite));
  if (max <= 0) return 0.01;
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1];
  return steps.find((s) => s >= max) ?? 1;
}

/**
 * `count` evenly spaced time labels across [fromMs, toMs] in `tz`: dates ("Dec 7") over spans of
 * two days or more, else clock times ("03:05"). `at` is the label's place, 0..1.
 */
export function axisTicks(fromMs: number, toMs: number, tz: string, count: number): { at: number; text: string }[] {
  if (!(toMs > fromMs) || count < 2) return [];
  const days = toMs - fromMs >= 2 * 86_400_000;
  const f = days ? zoned("en-US", { month: "short", day: "numeric" }, tz) : zoned("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }, tz);
  return Array.from({ length: count }, (_, i) => {
    const at = i / (count - 1);
    return { at, text: f.format(fromMs + at * (toMs - fromMs)) };
  });
}

// Project settings › Releases (Figma RL9) ---------------------------------------------------------

export const ORDERING_CHOICES: readonly { id: ReleaseOrdering; label: string; help: string }[] = [
  { id: "time", label: "By time", help: "The release first seen later is newer. Works for any version name." },
  { id: "semver", label: "By version (semver)", help: "2.10.0 is newer than 2.9.3. Versions that are not semver fall back to time." },
];

/** Whether a value is a release ordering (a Server Action re-checks its input). */
export const isReleaseOrdering = (v: unknown): v is ReleaseOrdering => v === "time" || v === "semver";

/** The release step for a GitHub Actions deploy workflow, from packages/action-release/README.md. */
export function releaseActionYaml(appName: string, environment: string): string {
  return [
    "# .github/workflows/deploy.yml",
    "- uses: actions/checkout@v4",
    "  with:",
    "    fetch-depth: 0",
    "- uses: apilens/apilens/packages/action-release@main",
    "  with:",
    "    api-key: ${{ secrets.APILENS_API_KEY }}",
    `    app-id: ${appName || "orders-api"}`,
    `    environment: ${environment || "production"}`,
  ].join("\n");
}

/**
 * Full sha → how many Issues name the commit their suspect, from `GET /releases/{id}/suspects`;
 * commits no Issue suspects are left out. Null (the read failed or does not exist yet) reads as none.
 */
export function suspectsBySha(s: { commits: readonly { sha: string; issue_count: number }[] | null } | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of s?.commits ?? []) if (c.issue_count > 0) out[c.sha] = (out[c.sha] ?? 0) + c.issue_count;
  return out;
}
