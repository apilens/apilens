// Project settings → Apps (Figma 01b Apps): the project's apps with the environments and SDK each
// one's SDKs reported (`GET /apps/{id}/metadata`). Pure; safe in Client Components.
import { CONNECT_LANGUAGES, FRAMEWORKS } from "./connect";
import type { AppEnvironmentReport, ManagedApp } from "./identity";

/** What a cell shows when the app's reports could not be read, or say nothing. */
export const NO_VALUE = "–";

/** One row of the Apps table: an active app and what its SDKs reported (null when that could not be read). */
export interface SettingsAppRow {
  app: ManagedApp;
  reports: AppEnvironmentReport[] | null;
}

// Frameworks the SDKs report that the Connect wizard does not list, by language.
const EXTRA: Readonly<Record<string, "python" | "node" | "java">> = {
  aiohttp: "python",
  sanic: "python",
  tornado: "python",
  asgi: "python",
  wsgi: "python",
  node: "node",
  http: "node",
  next: "node",
  nextjs: "node",
  servlet: "java",
  jakarta: "java",
  micronaut: "java",
  quarkus: "java",
};

/** The SDK's language from the framework it reported (`fastapi` → Python, `spring-boot` → Java), or "". */
export function sdkLanguage(framework: string): string {
  const f = framework.trim().toLowerCase();
  if (!f) return "";
  const id = FRAMEWORKS.find((o) => f === o.id || f.startsWith(`${o.id}-`) || f.startsWith(`${o.id}.`))?.language ?? EXTRA[f.split(/[-.]/)[0]];
  return CONNECT_LANGUAGES.find((l) => l.id === id)?.label ?? "";
}

/** The newest report, by when it arrived. */
function latest(reports: readonly AppEnvironmentReport[]): AppEnvironmentReport | undefined {
  let best: AppEnvironmentReport | undefined;
  for (const r of reports) if (!best || (Date.parse(r.received_at) || 0) > (Date.parse(best.received_at) || 0)) best = r;
  return best;
}

/** The SDK an app last reported: `Python 0.5.0`, `SDK 0.5.0` when the language is unknown, or "–". */
export function appSdkText(reports: readonly AppEnvironmentReport[] | null): string {
  const r = reports ? latest(reports) : undefined;
  if (!r) return NO_VALUE;
  return [sdkLanguage(r.framework) || (r.sdk_version ? "SDK" : ""), r.sdk_version].filter(Boolean).join(" ") || NO_VALUE;
}

/** The environments an app's SDKs reported from, once each: `production, staging`, or "–". */
export function appEnvironmentsText(reports: readonly AppEnvironmentReport[] | null): string {
  const names = [...new Set((reports ?? []).map((r) => r.environment).filter(Boolean))];
  return names.length > 0 ? names.join(", ") : NO_VALUE;
}

/** When data last arrived: `Just now`, `3 min ago`, `2 h ago`, `5 days ago`, or `No data yet`. */
export function lastSeenShort(iso: string | null, now: number): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return "No data yet";
  const m = Math.floor(Math.max(0, now - t) / 60_000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

/** What removing `app` does, for the confirm dialog (`DELETE /projects/{slug}/apps/{id}`). */
export function removeExplainer(app: Pick<ManagedApp, "slug">): string {
  return `It leaves this list. Data already received is kept. For 30 days, data an SDK sends as ${app.slug} is rejected; after that the name is free for a new app.`;
}
