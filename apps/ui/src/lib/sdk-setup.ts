// Project settings → SDK setup (#817): the install steps for a project's SDK.
// The snippets come from `snippetsFor` in lib/install.ts and the languages from lib/instrument.ts. Pure; safe in Client Components.
import { runtimeLine } from "./capture-policy";
import type { AppEnvironmentReport, IngestStatus, NamedApp } from "./identity";
import { DEFAULT_POSTURE, type Snippet, snippetsFor } from "./install";
import { LANGUAGES, type Language } from "./instrument";

/** The languages with an APILens SDK, one tab each. */
export const SDK_LANGUAGES: readonly Language[] = LANGUAGES.filter((l) => Boolean(l.sdk));

/** The docs setup guide each SDK's snippet follows (apps/docs/setup-guides). */
const SDK_GUIDES: Readonly<Record<string, { path: string; framework: string }>> = {
  python: { path: "setup-guides/fastapi", framework: "FastAPI" },
  node: { path: "setup-guides/express", framework: "Express" },
  java: { path: "setup-guides/spring-mvc", framework: "Spring MVC" },
};

/** Every framework guide in the docs per SDK language (apps/docs/content/(docs)/(sdks)/(<lang>)/setup-guides). */
const FRAMEWORK_GUIDES: Readonly<Record<string, readonly { label: string; slug: string }[]>> = {
  python: [
    { label: "FastAPI", slug: "fastapi" },
    { label: "Django", slug: "django" },
    { label: "Flask", slug: "flask" },
    { label: "Starlette", slug: "starlette" },
    { label: "Litestar", slug: "litestar" },
    { label: "BlackSheep", slug: "blacksheep" },
  ],
  node: [
    { label: "Express", slug: "express" },
    { label: "Fastify", slug: "fastify" },
    { label: "Koa", slug: "koa" },
    { label: "Hono", slug: "hono" },
    { label: "NestJS", slug: "nestjs" },
  ],
  java: [
    { label: "Spring MVC", slug: "spring-mvc" },
    { label: "Spring WebFlux", slug: "spring-webflux" },
  ],
};

/** The docs' framework guides for `language`, each a full URL under `docs`, then "Other frameworks"; empty without an SDK. */
export function frameworkGuides(docs: string, language: string): { label: string; href: string }[] {
  const base = docs.replace(/\/+$/, "");
  const guides = FRAMEWORK_GUIDES[language];
  if (!guides) return [];
  return [...guides.map((g) => ({ label: g.label, href: `${base}/setup-guides/${g.slug}` })), { label: "Other frameworks", href: `${base}/setup-guides/other-frameworks` }];
}

/** The docs page for `language`'s SDK, or undefined for a language without one. */
export function sdkDocs(docs: string, language: string): { href: string; framework: string } | undefined {
  const guide = SDK_GUIDES[language];
  if (!guide) return undefined;
  return { href: `${docs.replace(/\/+$/, "")}/${guide.path}`, framework: guide.framework };
}

/** The app name the setup snippets show: each service sends its own, or they all land in one app. */
export const APP_NAME_PLACEHOLDER = "your-app-name";

/** The SDKs' tracing guide under `docs`, where the Traces pages send people to set tracing up. */
export function tracingDocsUrl(docs: string): string {
  return `${docs.replace(/\/+$/, "")}/sdk-reference/tracing`;
}

/**
 * The snippets for `language`'s SDK, minimal (install, the key in the environment, the code that
 * sends data), with the key and app name placeholders: a stored key is never shown, and the
 * project's name would make every service one app. Capture tuning lives on the Capture and Privacy
 * pages.
 */
export function setupSnippets(language: string, _project: string, ingestUrl: string): Snippet[] {
  return snippetsFor({ language, appId: APP_NAME_PLACEHOLDER, ingestUrl, posture: DEFAULT_POSTURE, minimal: true });
}

/** One app's status: what its SDKs reported per environment; null when it could not be loaded. */
export interface AppSetupStatus {
  app: NamedApp;
  reports: AppEnvironmentReport[] | null;
}

/** The SDK an environment last reported: `FastAPI 0.115 · Python 3.13 · SDK 0.4.0`, or a fallback. */
export function reportedSdk(r: Pick<AppEnvironmentReport, "framework" | "framework_version" | "runtime_version" | "sdk_version">): string {
  return runtimeLine(r) || "Unknown SDK";
}

/** The line for the project's last data: when it last arrived, or that none has. */
export function lastDataLine(status: IngestStatus | null, ago: (at: string) => string): string {
  if (!status) return "Couldn’t check when data last arrived. Reload the page to try again.";
  if (!status.received || !status.last_at) return "No data received yet.";
  return `Last data received ${ago(status.last_at)}.`;
}
