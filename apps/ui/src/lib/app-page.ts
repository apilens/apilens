// An app's page (`/project/<project>/apps/<slug>`, Figma 5.15 "App page · redesign", P1–P7): what
// needs someone first, then each environment with the instances running there, then a small About.
// Every number is one the SDKs send: CPU and memory "of a limit" only with a limit, OOM kills and
// restarts only for containers, pod, node and region only when reported. Pure; safe in Client
// Components.
import { type AppListRow, type AttentionAction, type AttentionLinks, NO_VALUE, appListRow, appsHref, attentionFor, frameworkName, sdkLabel } from "./apps-list";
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
/** An app's page. An app named `new` would collide with Connect an app (`apps/new`), so its page lives at `apps/new/app`. */
export const appHref = (project: string, slug: string) => `${appsHref(project).split("?")[0]}/${slug === "new" ? "new/app" : encodeURIComponent(slug)}`;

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

// ------------------------------------------------------------------ the page body (P1–P7)

export type Tone = "default" | "warning" | "danger";

/** CPU or memory of one instance: the value in words and, against a limit, a 0–10 meter. */
export interface Meter {
  value: string;
  /** Tenths of the limit (0–10); null without a limit (no meter is drawn). */
  level: number | null;
  tone: Tone;
}

/** One running container (or process) of an environment: a row, and its side panel. */
export interface InstanceCard {
  id: string;
  /** The pod, else the host, else the SDK's instance id. */
  name: string;
  /** What went wrong today, in red (`2 OOM kills today`), or "". */
  flag: string;
  /** `Started 41 min ago · 4 workers · node gke-…`, `Started 12 d ago · VM · pid 2841`. */
  sub: string;
  /** Null when the SDK sends no CPU and memory. */
  cpu: Meter | null;
  memory: Meter | null;
  tone: Tone | "ended";
  /** The side panel's groups, fields the SDK did not report left out. */
  details: { title: string; rows: [string, string][] }[];
}

/** One thing that needs someone: the problem (coloured), one sentence of why, one action. */
export interface Issue {
  problem: string;
  detail: string;
  tone: Tone;
  /** A page or docs link, or the instance whose panel it opens. */
  action: AttentionAction | { label: string; instance: string };
}

/** One environment: what runs there now, and what stopped today. */
export interface EnvironmentCard {
  environment: string;
  /** `v1.9.0`, `2 versions`, or "". */
  version: string;
  commit: string;
  /** `3 instances`, or "" when nothing runs. */
  count: string;
  /** Said instead of rows when nothing runs (`Not reporting since 09:12 · 2 instances then`). */
  note: string;
  noteTone: Tone;
  rows: InstanceCard[];
  /** `1 stopped today · OOM killed at 18:01`, folded over the stopped instances. */
  stopped: { text: string; tone: Tone; rows: InstanceCard[] } | null;
  /** Why some numbers are missing (no limits, no CPU and memory), with where to change it. */
  footnote: { text: string; link?: { label: string; href: string } } | null;
}

export interface AppPageBody {
  /** The header's word after the name: `2 things need you`, `Healthy`, `Stopped reporting at 09:12`. */
  headline: { text: string; tone: Tone | "muted" };
  issues: Issue[];
  environments: EnvironmentCard[];
  /** The About rail: label and value, in order. */
  about: [string, string][];
}

const PLATFORM: Record<string, string> = { k8s: "Kubernetes", ecs: "Amazon ECS", cloud_run: "Cloud Run", app_engine: "App Engine", heroku: "Heroku", fly: "Fly.io", lambda: "AWS Lambda", vm: "Virtual machine", bare: "Bare metal" };
const ENDED: Record<string, string> = { graceful: "Stopped normally", restart: "Restarted", oom: "OOM killed", suspected_oom: "Probably out of memory" };

const pct = (n: number) => `${n < 10 ? n.toFixed(1).replace(/\.0$/, "") : Math.round(n)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
const cores = (n: number) => (n < 10 ? n.toFixed(1).replace(/\.0$/, "") : String(Math.round(n)));
const level = (p: number) => Math.max(0, Math.min(10, Math.round(p / 10)));

/** A live instance: its last heartbeat in the last 2 minutes and its process not ended. */
function isLive(i: AppInstance, now: number): boolean {
  if (i.ended_at) return false;
  if (i.status) return i.status === "reporting";
  return now - Date.parse(i.last_seen_at) <= 2 * 60_000;
}

/** Inside a container the edge can tell restarts and OOM kills; on a VM or a laptop it can't. */
const inContainer = (i: AppInstance) => Boolean(i.container_id || i.pod_uid);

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

/** `v1.9.0` for a bare semver, the release as sent otherwise. */
const versionText = (r: string) => (/^\d+\.\d+/.test(r) ? `v${r}` : r);

/** What happened to a container today: OOM kills, likely OOMs and restarts, each counted once. */
interface DayEvents {
  oomKills: number;
  suspected: number;
  restarts: number;
  list: InstanceEvent[];
}

/**
 * The day's events of a group of instances. One OOM kill can arrive twice (the cgroup's oom_kill
 * seen by a sibling, and the instance's end as oom), and every worker of a pod shares them: events
 * are counted once per container and minute, and an oom end within two minutes after an oom_kill
 * is the same kill.
 */
function dayEvents(events: readonly InstanceEvent[], members: readonly AppInstance[], dayAgo: number): DayEvents {
  const ids = new Set(members.map((m) => m.instance_id));
  const pods = new Set(members.map((m) => m.pod_name).filter(Boolean));
  const containers = new Set(members.map((m) => m.container_id).filter(Boolean));
  const seen = new Set<string>();
  const list: InstanceEvent[] = [];
  for (const e of [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (Date.parse(e.at) < dayAgo) continue;
    if (!(ids.has(e.instance_id) || (e.pod_name && pods.has(e.pod_name)) || (e.container_id && containers.has(e.container_id)))) continue;
    const key = `${e.kind}|${e.container_id || e.pod_name || e.instance_id}|${e.at.slice(0, 16)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(e);
  }
  let oomKills = 0;
  let suspected = 0;
  let restarts = 0;
  const kills: number[] = [];
  for (const e of list) {
    const at = Date.parse(e.at);
    if (e.kind === "oom_kill") {
      const n = Number(e.details?.count);
      oomKills += Number.isFinite(n) && n > 0 ? n : 1;
      kills.push(at);
    } else if (e.kind === "oom") {
      if (!kills.some((k) => at - k >= 0 && at - k <= 120_000)) oomKills += 1;
    } else if (e.kind === "suspected_oom") suspected += 1;
    else restarts += 1;
  }
  return { oomKills, suspected, restarts, list };
}

/** One row (and panel) for a group of instances sharing a container: its workers report the same container numbers. */
function instanceCard(members: AppInstance[], events: readonly InstanceEvent[], live: boolean, now: number, tz: string): InstanceCard & { memPct: number | null; day: DayEvents } {
  const i = members.reduce((a, b) => (Date.parse(a.last_seen_at) >= Date.parse(b.last_seen_at) ? a : b));
  const day = dayEvents(events, members, now - 24 * 3600_000);
  const r = live ? (i.resources ?? null) : null;
  const container = inContainer(i);
  const name = (i.pod_name && !i.hostname_guess ? i.pod_name : "") || i.hostname || i.pod_name || i.instance_id;
  const start = i.process_start_time ?? i.first_seen_at;
  const lang = sdkLabel(i.sdk_name);
  const sdk = [lang && `${lang} SDK`, i.sdk_version].filter(Boolean).join(" ");
  const version = i.release ? versionText(i.release) : "";
  const endedAt = i.ended_at ?? i.last_seen_at;
  const shortPlatform = i.platform === "vm" ? "VM" : i.platform === "bare" ? "Bare metal" : "";

  let cpu: Meter | null = null;
  let memory: Meter | null = null;
  let memPct: number | null = null;
  if (r) {
    cpu = r.cpu_pct != null ? { value: pct(r.cpu_pct), level: level(r.cpu_pct), tone: r.cpu_pct >= 90 ? "warning" : "default" } : { value: NO_VALUE, level: null, tone: "default" };
    const mem = r.mem_working_set ?? r.mem_rss;
    if (mem != null && r.mem_limit) {
      memPct = r.mem_pct ?? (mem / r.mem_limit) * 100;
      memory = { value: `${formatBytes(mem)} of ${formatBytes(r.mem_limit)}`, level: level(memPct), tone: memPct >= 95 ? "danger" : memPct >= 90 ? "warning" : "default" };
    } else memory = { value: mem != null ? formatBytes(mem) : NO_VALUE, level: null, tone: "default" };
  }

  const flag = !container ? "" : day.oomKills ? `${plural(day.oomKills, "OOM kill")} today` : day.suspected ? "Probably ran out of memory today" : day.restarts ? `Restarted ${times(day.restarts)} today` : "";
  const sub = live
    ? [`Started ${relative(start, now)}`, members.length > 1 ? `${members.length} workers` : "", shortPlatform, i.node_name ? `node ${i.node_name}` : "", !container && i.pid != null ? `pid ${i.pid}` : ""]
    : [`${ENDED[i.ended_reason ?? ""] ?? "Stopped reporting"} at ${clockOrDay(endedAt, now, tz)}`, `ran ${formatSpan((Date.parse(endedAt) - Date.parse(start)) / 1000)}`];
  const keep = (rows: [string, string | null | undefined | false][]) => rows.filter((x): x is [string, string] => Boolean(x[1]));
  const limitCores = r?.cpu_limit_cores ?? null;
  const hostCores = r?.cpu_pct && r.cpu_cores != null && r.cpu_pct > 0 ? (r.cpu_cores * 100) / r.cpu_pct : null;
  const details = [
    {
      title: "Now",
      rows: keep([
        ["Status", live ? `Reporting · last heartbeat ${lastSeenShort(i.last_seen_at, now).toLowerCase()}` : sub[0]],
        ["CPU", r?.cpu_pct != null ? `${pct(r.cpu_pct)} of ${limitCores ? `its ${cores(limitCores)}-core limit` : hostCores ? `the ${cores(hostCores)} cores it can use (no limit)` : "the cores it can use"}` : null],
        ["Memory", memory && memory.value !== NO_VALUE ? `${memory.value}${memPct != null ? ` (${pct(memPct)})` : r?.mem_limit ? "" : container ? " · no memory limit set" : " · the process's own use"}` : null],
        ["Held back", r?.throttled_ratio != null && limitCores ? `${pct(r.throttled_ratio * 100)} of CPU periods` : null],
        ["Event loop p99", r?.runtime?.event_loop_p99 != null ? `${Math.round(r.runtime.event_loop_p99)} ms` : null],
        ["Heap", r?.runtime?.heap_used != null ? formatBytes(r.runtime.heap_used) : null],
      ]),
    },
    {
      title: "Where it runs",
      rows: keep([
        ["Platform", i.platform ? (PLATFORM[i.platform] ?? i.platform) : null],
        ["Pod", i.pod_name && !i.hostname_guess ? i.pod_name : null],
        ["Namespace", i.namespace],
        ["Node", i.node_name],
        ["Region", i.region],
        ["Container", i.container_id ? i.container_id.replace(/^[a-z-]+:\/\//, "").slice(0, 12) : null],
        ["Host", i.hostname],
        ["Workers", members.length > 1 ? `${members.length} processes: pid ${members.map((m) => m.pid ?? "?").join(", ")}` : null],
      ]),
    },
    {
      title: "Process",
      rows: keep([
        ["Version", [version, i.commit?.slice(0, 7)].filter(Boolean).join(" · ") || null],
        ["SDK", sdk || null],
        ["Runtime", i.runtime ? i.runtime.replace(/^(\w)/, (c) => c.toUpperCase()) : null],
        ["Started", `${dayClock(start, now, tz)} · ${relative(start, now)}`],
        ["PID", members.length === 1 && i.pid != null ? String(i.pid) : null],
      ]),
    },
    {
      title: "Last 24 hours",
      rows: container
        ? ([["Restarts", day.list.length ? day.list.map((e) => `${e.kind === "restart" ? "Restart" : e.kind === "suspected_oom" ? "Probably OOM" : "OOM kill"} ${clockOrDay(e.at, now, tz)}`).join(", ") : "None"]] as [string, string][])
        : ([["Restarts", "Not detected outside containers"]] as [string, string][]),
    },
  ].filter((g) => g.rows.length > 0);

  const tone: InstanceCard["tone"] = !live ? "ended" : day.oomKills > 0 || memory?.tone === "danger" ? "danger" : cpu?.tone === "warning" || memory?.tone === "warning" ? "warning" : "default";
  return { id: i.instance_id, name, flag, sub: sub.filter(Boolean).join(" · "), cpu, memory, tone, details, memPct, day };
}

/** Groups instances by container (pod, else container id), else keeps each process apart. */
function byContainer(list: readonly AppInstance[]): AppInstance[][] {
  const groups = new Map<string, AppInstance[]>();
  for (const i of list) {
    const key = i.pod_uid || i.container_id || `i:${i.instance_id}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  return [...groups.values()];
}

/**
 * The page under the header, from the header's row, `GET /apps/{id}/status` (null when it failed)
 * and the last day's `GET /apps/{id}/instance-events`. App-level problems are the Apps list's
 * (not reporting, refusing, dropping, old SDK), so both pages agree; instance problems come from
 * what the SDKs measured.
 */
export function appPageBody(
  app: ManagedApp,
  header: AppHeader,
  status: Pick<AppStatus, "environments" | "instances"> | null,
  events: readonly InstanceEvent[] | null,
  links: AttentionLinks & { capture: string },
  now: number,
  tz = "UTC",
): AppPageBody {
  const issues: Issue[] = [];
  if (header.status !== "new" && header.status !== "reporting" && header.status !== "waiting") {
    const a = attentionFor(header, links, [], now, tz);
    if (a) issues.push({ problem: a.problem, detail: a.detail, tone: header.tone === "danger" ? "danger" : "warning", action: a.action });
  }

  const instances = status?.instances ?? [];
  const environments: EnvironmentCard[] = [];
  const envs = [...(status?.environments ?? [])].sort((a, b) => (a.environment === "production" ? -1 : b.environment === "production" ? 1 : a.environment.localeCompare(b.environment)));
  for (const env of envs) {
    const mine = instances.filter((i) => i.environment === env.environment);
    const live = mine.filter((i) => isLive(i, now));
    const cards = byContainer(live).map((g) => instanceCard(g, events ?? [], true, now, tz));
    const rank = { danger: 0, warning: 1, default: 2, ended: 3 };
    cards.sort((a, b) => rank[a.tone] - rank[b.tone] || a.name.localeCompare(b.name));

    for (const c of cards) {
      const i = live.find((x) => x.instance_id === c.id);
      const r = i?.resources;
      if (c.memory && c.memPct != null && c.memPct >= 90 && r) {
        const mem = r.mem_working_set ?? r.mem_rss ?? 0;
        issues.push({
          problem: `Memory at ${pct(c.memPct)} on ${c.name}`,
          detail: `${formatBytes(mem)} of its ${formatBytes(r.mem_limit ?? 0)} memory limit. At the limit the kernel stops it${c.day.oomKills ? `, and that happened ${times(c.day.oomKills)} today` : ""}.`,
          tone: c.memPct >= 95 || c.day.oomKills ? "danger" : "warning",
          action: { label: "See instance", instance: c.id },
        });
      } else if (c.day.oomKills) {
        issues.push({
          problem: `${c.name} was OOM killed ${times(c.day.oomKills)} today`,
          detail: "The kernel stopped it at its memory limit. It came back, but the requests it was serving were lost.",
          tone: "danger",
          action: { label: "See instance", instance: c.id },
        });
      }
      if (r?.cpu_pct != null && r.cpu_pct >= 90) {
        const used = r.cpu_cores;
        const limit = r.cpu_limit_cores;
        const held = r.throttled_ratio != null && limit && r.throttled_ratio >= 0.05 ? ` and held back ${pct(r.throttled_ratio * 100)} of the time, so its requests wait for CPU` : "";
        issues.push({
          problem: `CPU at ${pct(r.cpu_pct)} on ${c.name}`,
          detail: limit
            ? `Using ${used != null ? cores(used) : "most"} of its ${cores(limit)}-core limit${held}.`
            : `Using ${used != null ? `${cores(used)} cores, ` : ""}most of what it can use on this host. It has no CPU limit, so it isn't held back.`,
          tone: "warning",
          action: { label: "See instance", instance: c.id },
        });
      }
    }

    const dayAgo = now - 24 * 3600_000;
    const ended = mine.filter((i) => !isLive(i, now) && i.ended_at && Date.parse(i.ended_at) >= dayAgo);
    const endedCards = byContainer(ended).map((g) => instanceCard(g, events ?? [], false, now, tz));
    const lastEnded = [...ended].sort((a, b) => Date.parse(b.ended_at ?? "") - Date.parse(a.ended_at ?? ""))[0];
    const stopped = endedCards.length
      ? {
          text: `${endedCards.length} stopped today · ${ENDED[lastEnded?.ended_reason ?? ""] ?? "Stopped reporting"} at ${clockOrDay(lastEnded?.ended_at ?? "", now, tz)}`,
          tone: (ended.some((i) => i.ended_reason === "oom") ? "danger" : "default") as Tone,
          rows: endedCards,
        }
      : null;

    const releases = [...new Set(live.map((i) => i.release).filter(Boolean))];
    const reporting = env.status === "reporting" && cards.length > 0;
    const thenCount = mine.filter((i) => Math.abs(Date.parse(i.last_seen_at) - Date.parse(env.last_seen_at)) <= 180_000).length;
    const withRes = live.filter((i) => i.resources);
    let footnote: EnvironmentCard["footnote"] = null;
    if (live.length && !withRes.length) {
      footnote = { text: "CPU and memory aren’t shown: this SDK version doesn’t send them, or resource sampling is off for this app in", link: { label: "Capture settings", href: links.capture } };
    } else if (withRes.length && withRes.every((i) => !inContainer(i))) {
      footnote = { text: "These instances run outside containers, so memory is each process’s own use, with no limit to compare with. Out-of-memory stops and restarts can’t be detected here." };
    } else if (withRes.length && withRes.every((i) => !i.resources?.mem_limit)) {
      footnote = { text: "No memory limit is set on these containers, so memory shows without a ceiling." };
    }
    environments.push({
      environment: env.environment,
      version: reporting ? (releases.length > 1 ? `${releases.length} versions` : releases[0] ? versionText(releases[0]) : "") : "",
      commit: reporting && releases.length === 1 ? (live.find((i) => i.commit)?.commit ?? "").slice(0, 7) : "",
      count: reporting ? plural(cards.length, "instance") : "",
      note: reporting
        ? ""
        : env.status === "reporting" || env.status === "stale"
          ? `No instance running now · last heartbeat ${lastSeenShort(env.last_seen_at, now).toLowerCase()}`
          : `Not reporting since ${clockOrDay(env.last_seen_at, now, tz)}${thenCount ? ` · ${plural(thenCount, "instance")} then` : ""}`,
      noteTone: !reporting && env.status === "silent" ? "danger" : "default",
      rows: reporting ? cards.map(({ memPct: _m, day: _d, ...c }) => c) : [],
      stopped: stopped ? { ...stopped, rows: stopped.rows.map(({ memPct: _m, day: _d, ...c }) => c) } : null,
      footnote: reporting ? footnote : null,
    });
  }
  issues.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "danger" ? -1 : b.tone === "danger" ? 1 : 0));

  const need = issues.length;
  const headline: AppPageBody["headline"] =
    header.status === "waiting"
      ? { text: "Waiting for first data", tone: "muted" }
      : header.status === "not_reporting" && !header.silentEnvironments.length && issues[0]
        ? { text: issues[0].problem, tone: "danger" }
        : need
          ? { text: `${need} ${need === 1 ? "thing needs" : "things need"} you`, tone: issues.some((x) => x.tone === "danger") ? "danger" : "warning" }
          : { text: "Healthy", tone: "default" };

  const o = header.outdated;
  const sdkFact = header.sdk === NO_VALUE ? NO_VALUE : `${header.sdk.replace(header.sdks[0] ?? "", `${header.sdks[0] ?? ""} SDK`).trim()}${o ? ` · ${o.latest} is out` : header.known ? " · up to date" : ""}`;
  const about: [string, string][] = [
    ["Status", header.statusText],
    ["SDK", sdkFact],
    ["Framework", header.framework],
    ["Runtime", header.runtime],
    ["First data", header.firstData],
    ["Created", app.created_by === "sdk" ? `By an SDK${app.created_by_key_name ? `, with the key ${app.created_by_key_name}` : ""}` : "From the dashboard"],
  ];
  return { headline, issues, environments, about };
}
