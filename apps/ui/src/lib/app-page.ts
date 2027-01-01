// An app's page (`/project/<project>/apps/<slug>`, Figma 5.15 "App page", B1–B5): the header first,
// the app's name and one row of facts in plain words, with links that open Traffic and Explore
// narrowed to the app. Pure; safe in Client Components.
import { type AppListRow, NO_VALUE, appListRow, appsHref, frameworkName, sdkLabel } from "./apps-list";
import { formatBytes, formatSpan } from "./format";
import type { AppEnvironmentReport, AppInstance, AppStatus, AppTraffic, InstanceEvent, ManagedApp } from "./identity";
import { lastSeenShort, sdkLanguage } from "./settings-apps";

export interface AppHeader extends AppListRow {
  /** `FastAPI 0.115.0`, or —. */
  framework: string;
  /** `Python 3.12.4`, `3.12.4` when the language is unknown, or —. */
  runtime: string;
  /** When the first data arrived: `Today 09:40`, `Nov 22`, `Nov 22, 2025`, or —. */
  firstData: string;
}

/** An app's page. */
export const appHref = (project: string, slug: string) => `${appsHref(project).split("?")[0]}/${encodeURIComponent(slug)}`;

/** The newest report, by when it arrived. */
function latest(reports: readonly AppEnvironmentReport[]): AppEnvironmentReport | undefined {
  let best: AppEnvironmentReport | undefined;
  for (const r of reports) if (!best || (Date.parse(r.received_at) || 0) > (Date.parse(best.received_at) || 0)) best = r;
  return best;
}

function dayText(iso: string | null, now: number, tz: string): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return NO_VALUE;
  const d = new Date(t);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  if (day(d) === day(new Date(now))) return `Today ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz })}`;
  const sameYear = d.toLocaleDateString("en-US", { year: "numeric", timeZone: tz }) === new Date(now).toLocaleDateString("en-US", { year: "numeric", timeZone: tz });
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: tz });
}

/**
 * The header of an app's page from its lifecycle, its last hour (`GET /traffic/apps`, undefined
 * when that read failed) and what its SDKs reported at startup (`GET /apps/{id}/metadata`, null when
 * that read failed). The state and its words are the Apps list's, so the two pages agree.
 */
export function appHeader(app: ManagedApp, traffic: AppTraffic | undefined, reports: readonly AppEnvironmentReport[] | null, now: number, tz = "UTC"): AppHeader {
  const row = appListRow(app, traffic, now, tz);
  const r = reports ? latest(reports) : undefined;
  // The language from the framework, else from the SDK the heartbeats name (`celery` is Python's).
  const language = (r ? sdkLanguage(r.framework) : "") || row.sdks[0] || "";
  return {
    ...row,
    framework: r?.framework ? [frameworkName(r.framework), r.framework_version].filter(Boolean).join(" ") : NO_VALUE,
    runtime: r?.runtime_version ? (language && !r.runtime_version.toLowerCase().startsWith(language.toLowerCase()) ? `${language} ${r.runtime_version}` : r.runtime_version) : NO_VALUE,
    firstData: dayText(app.first_seen_at, now, tz),
  };
}

// ------------------------------------------------------------------ running now (Figma C1–C4)

/** One version running in one environment. */
export interface RunningVersion {
  /** `v1.4.2`, or "" when the instances sent no release. */
  version: string;
  /** The short commit, or "". */
  commit: string;
  instances: number;
  /** When its oldest live instance started reporting: `Today 09:31`, `Dec 29, 17:40`. */
  since: string;
}

/** One environment of Running now: its state in words and the versions its live instances run. */
export interface RunningEnvironment {
  environment: string;
  note: string;
  tone: "default" | "warning" | "danger";
  live: number;
  versions: RunningVersion[];
}

const clock = (d: Date, tz: string) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz });

/** `Today 09:31`, `Dec 29, 17:40`. */
function dayTime(iso: string, now: number, tz: string): string {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  if (day(d) === day(new Date(now))) return `Today ${clock(d, tz)}`;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz })}, ${clock(d, tz)}`;
}

/** `09:12` when it was today, `Dec 30` before. */
function sinceWords(iso: string, now: number, tz: string): string {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  return day(d) === day(new Date(now)) ? clock(d, tz) : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz });
}

/** A live instance: its last heartbeat in the last 2 minutes and its process not ended. */
function isLive(i: AppInstance, now: number): boolean {
  if (i.ended_at) return false;
  if (i.status) return i.status === "reporting";
  return now - Date.parse(i.last_seen_at) <= 2 * 60_000;
}

/**
 * Running now from `GET /apps/{id}/status`: per environment (by name) its state and the versions its
 * live instances run, most instances first. Several versions at once is amber; an environment that
 * stopped reporting is red and runs nothing. Only present state: comparing versions is Releases'.
 */
export function runningNow(status: Pick<AppStatus, "environments" | "instances">, now: number, tz = "UTC"): RunningEnvironment[] {
  const out: RunningEnvironment[] = [];
  for (const env of [...(status.environments ?? [])].sort((a, b) => a.environment.localeCompare(b.environment))) {
    const live = (status.instances ?? []).filter((i) => i.environment === env.environment && isLive(i, now));
    const groups = new Map<string, AppInstance[]>();
    for (const i of live) groups.set(i.release, [...(groups.get(i.release) ?? []), i]);
    const versions = [...groups]
      .map(([release, list]): RunningVersion => {
        const oldest = list.reduce((a, b) => (Date.parse(a.first_seen_at) <= Date.parse(b.first_seen_at) ? a : b));
        return {
          version: release ? versionText(release) : "",
          commit: (list.find((i) => i.commit)?.commit ?? "").slice(0, 7),
          instances: list.length,
          since: dayTime(oldest.first_seen_at, now, tz),
        };
      })
      .sort((a, b) => b.instances - a.instances || a.version.localeCompare(b.version));
    const reporting = env.status === "reporting";
    out.push({
      environment: env.environment,
      note: !reporting ? `Not reporting since ${sinceWords(env.last_seen_at, now, tz)}` : versions.length > 1 ? `${versions.length} versions running` : "Reporting",
      tone: !reporting ? "danger" : versions.length > 1 ? "warning" : "default",
      live: reporting ? Math.max(env.live_instances, live.length) : 0,
      versions: reporting ? versions : [],
    });
  }
  return out;
}

/** `v1.9.0` for a bare semver, the release as sent otherwise. */
const versionText = (r: string) => (/^\d+\.\d+/.test(r) ? `v${r}` : r);

// ------------------------------------------------------------------ instances (Figma D1–D3)

/** One instance (process) of an app, in words: a row of Instances and its side panel. */
export interface InstanceRow {
  id: string;
  /** The pod, else the host, else the SDK's instance id. */
  name: string;
  /** `production · v1.9.0 · Python SDK 0.6.1`. */
  sub: string;
  /** Live: since when (`2 d 4 h ago`); ended: how long it ran (`Ran 3 h 12 min`). */
  started: string;
  /** Restarts and OOM kills over 24 hours, or how it ended. */
  restarts: string;
  cpu: string;
  memory: string;
  lastSeen: string;
  /** danger: OOM kills or memory at its limit; warning: CPU or memory at 90%+; ended: stopped. */
  tone: "default" | "warning" | "danger" | "ended";
  cpuHot: boolean;
  memTone: "default" | "warning" | "danger";
  restartsBad: boolean;
  /** The side panel's groups, fields the SDK did not report left out. */
  details: { title: string; rows: [string, string][] }[];
}

const PLATFORM: Record<string, string> = { k8s: "Kubernetes", ecs: "Amazon ECS", cloud_run: "Cloud Run", app_engine: "App Engine", heroku: "Heroku", fly: "Fly.io", lambda: "AWS Lambda", vm: "Virtual machine", bare: "Bare metal" };
const ENDED: Record<string, string> = { graceful: "Stopped normally", restart: "Restarted", oom: "OOM killed", suspected_oom: "Probably OOM killed" };

const pct = (n: number) => `${n < 10 ? n.toFixed(1).replace(/\.0$/, "") : Math.round(n)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Instances from `GET /apps/{id}/status` and the last day's `GET /apps/{id}/instance-events`: live ones first (worst first), then the ones that stopped in the last 24 hours. */
export function instanceRows(
  status: Pick<AppStatus, "instances">,
  events: readonly InstanceEvent[] | null,
  now: number,
  tz = "UTC",
): { live: InstanceRow[]; ended: InstanceRow[] } {
  const live: InstanceRow[] = [];
  const ended: InstanceRow[] = [];
  const dayAgo = now - 24 * 3600_000;
  const endedAtMs = new Map<string, number>();
  for (const i of status.instances ?? []) {
    const isLive = isLiveInstance(i, now);
    if (!isLive && Date.parse(i.ended_at ?? i.last_seen_at) < dayAgo) continue;
    const mine = (events ?? []).filter((e) => Date.parse(e.at) >= dayAgo && (e.instance_id === i.instance_id || (i.pod_name && e.pod_name === i.pod_name)));
    const ooms = mine.filter((e) => e.kind !== "restart").length;
    const restarts = mine.length - ooms;
    const r = i.resources ?? null;
    const memPct = r?.mem_pct ?? (r?.mem_working_set != null && r.mem_limit ? (r.mem_working_set / r.mem_limit) * 100 : null);
    const memTone: InstanceRow["memTone"] = memPct == null ? "default" : memPct >= 95 ? "danger" : memPct >= 90 ? "warning" : "default";
    const cpuHot = r?.cpu_pct != null && r.cpu_pct >= 90;
    const mem = r?.mem_working_set ?? r?.mem_rss ?? null;
    const start = i.process_start_time ?? i.first_seen_at;
    const lang = sdkLabel(i.sdk_name);
    const sdk = [lang && `${lang} SDK`, i.sdk_version].filter(Boolean).join(" ");
    const version = i.release ? versionText(i.release) : "";
    const name = i.pod_name || i.hostname || i.instance_id;
    const endedAt = i.ended_at ?? i.last_seen_at;
    const row: InstanceRow = {
      id: i.instance_id,
      name,
      sub: [i.environment, version, sdk].filter(Boolean).join(" · "),
      started: isLive ? `${relative(start, now)}` : `Ran ${formatSpan((Date.parse(endedAt) - Date.parse(start)) / 1000)}`,
      restarts: isLive
        ? ooms
          ? plural(ooms, "OOM kill")
          : restarts
            ? plural(restarts, "restart")
            : "0"
        : `${ENDED[i.ended_reason ?? ""] ?? "Stopped reporting"} ${clockOrDay(endedAt, now, tz)}`,
      cpu: isLive && r?.cpu_pct != null ? pct(r.cpu_pct) : "—",
      memory: isLive && mem != null ? (r?.mem_limit ? `${formatBytes(mem)} of ${formatBytes(r.mem_limit)}` : formatBytes(mem)) : "—",
      lastSeen: isLive ? lastSeenShort(i.last_seen_at, now).replace("Just now", "just now") : clockOrDay(endedAt, now, tz),
      tone: !isLive ? "ended" : ooms > 0 || memTone === "danger" ? "danger" : cpuHot || memTone === "warning" ? "warning" : "default",
      cpuHot: isLive && cpuHot,
      memTone: isLive ? memTone : "default",
      restartsBad: ooms > 0 || (!isLive && (i.ended_reason === "oom" || i.ended_reason === "suspected_oom")),
      details: [],
    };
    const keep = (rows: [string, string | null | undefined | false][]) => rows.filter((x): x is [string, string] => Boolean(x[1]));
    row.details = [
      {
        title: "Now",
        rows: keep([
          ["Status", isLive ? `Reporting · last heartbeat ${lastSeenShort(i.last_seen_at, now).toLowerCase()}` : row.restarts],
          ["CPU", isLive && r?.cpu_pct != null ? `${pct(r.cpu_pct)}${r.cpu_limit_cores ? ` of ${r.cpu_limit_cores} ${r.cpu_limit_cores === 1 ? "core" : "cores"}` : ""}` : null],
          ["Memory", isLive && mem != null ? `${row.memory}${memPct != null ? ` (${pct(memPct)})` : ""}` : null],
          ["Throttled", isLive && r?.throttled_ratio != null ? `${pct(r.throttled_ratio * 100)} of CPU periods` : null],
          ["Event loop p99", isLive && r?.runtime?.event_loop_p99 != null ? `${Math.round(r.runtime.event_loop_p99)} ms` : null],
          ["Heap", isLive && r?.runtime?.heap_used != null ? formatBytes(r.runtime.heap_used) : null],
        ]),
      },
      {
        title: "Where it runs",
        rows: keep([
          ["Platform", i.platform ? (PLATFORM[i.platform] ?? i.platform) : null],
          ["Pod", i.pod_name],
          ["Namespace", i.namespace],
          ["Node", i.node_name],
          ["Region", i.region],
          ["Container", i.container_id ? i.container_id.slice(0, 12) : null],
          ["Host", i.hostname ? `${i.hostname}${i.hostname_guess ? " (guessed)" : ""}` : null],
        ]),
      },
      {
        title: "Process",
        rows: keep([
          ["Version", [version, i.commit?.slice(0, 7)].filter(Boolean).join(" · ") || null],
          ["SDK", sdk || null],
          ["Runtime", i.runtime ? i.runtime.replace(/^(\w)/, (c) => c.toUpperCase()) : null],
          ["Started", `${dayClock(start, now, tz)} · ${relative(start, now)}`],
          ["PID", i.pid != null ? String(i.pid) : null],
        ]),
      },
      {
        title: "Last 24 hours",
        rows: [["Restarts", mine.length ? mine.map((e) => `${e.kind === "restart" ? "Restart" : "OOM kill"} ${clockOrDay(e.at, now, tz)}`).join(", ") : "None"]] as [string, string][],
      },
    ].filter((g) => g.rows.length > 0);
    endedAtMs.set(row.id, Date.parse(endedAt));
    (isLive ? live : ended).push(row);
  }
  const rank = { danger: 0, warning: 1, default: 2, ended: 3 };
  live.sort((a, b) => rank[a.tone] - rank[b.tone] || a.name.localeCompare(b.name));
  ended.sort((a, b) => (endedAtMs.get(b.id) ?? 0) - (endedAtMs.get(a.id) ?? 0));
  return { live, ended };
}

function isLiveInstance(i: AppInstance, now: number): boolean {
  if (i.ended_at) return false;
  if (i.status) return i.status === "reporting";
  return now - Date.parse(i.last_seen_at) <= 2 * 60_000;
}

/** `2 d 4 h ago`, `41 min ago`, `just now`. */
function relative(iso: string, now: number): string {
  const s = (now - Date.parse(iso)) / 1000;
  return s < 60 ? "just now" : `${formatSpan(s)} ago`;
}

/** `14:02` today, `Dec 30` before. */
function clockOrDay(iso: string, now: number, tz: string): string {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  return day(d) === day(new Date(now))
    ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz })
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz });
}

/** `Today 13:21`, `Dec 31, 06:12`. */
function dayClock(iso: string, now: number, tz: string): string {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: tz });
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz });
  return day(d) === day(new Date(now)) ? `Today ${t}` : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz })}, ${t}`;
}
