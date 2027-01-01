// An app's page (`/project/<project>/apps/<slug>`, Figma 5.15 "App page", B1–B5): the header first,
// the app's name and one row of facts in plain words, with links that open Traffic and Explore
// narrowed to the app. Pure; safe in Client Components.
import { type AppListRow, NO_VALUE, appListRow, appsHref } from "./apps-list";
import { FRAMEWORKS } from "./connect";
import type { AppEnvironmentReport, AppTraffic, ManagedApp } from "./identity";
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
