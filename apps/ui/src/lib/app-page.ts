// An app's page (`/project/<project>/apps/<slug>`, Figma 5.15 "App page", B1–B5): the header first,
// the app's name and one row of facts in plain words, with links that open Traffic and Explore
// narrowed to the app. Pure; safe in Client Components.
import { type AppListRow, NO_VALUE, appListRow, appsHref } from "./apps-list";
import { FRAMEWORKS } from "./connect";
import type { AppEnvironmentReport, AppInstance, AppStatus, AppTraffic, ManagedApp } from "./identity";
import { sdkLanguage } from "./settings-apps";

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

/** `fastapi` → `FastAPI`; a framework the wizard doesn't list keeps its name, capitalised. */
function frameworkName(id: string): string {
  const f = id.trim().toLowerCase();
  const known = FRAMEWORKS.find((o) => f === o.id || f.startsWith(`${o.id}-`))?.label;
  return known ?? id.trim().charAt(0).toUpperCase() + id.trim().slice(1);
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
