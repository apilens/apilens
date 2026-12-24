// The "Connect an app" wizard (/project/<p>/connect): the frameworks it offers, the install line
// and code it shows for each, and the live status it derives from the connect-status route. Pure,
// so the snippets and the status rules are unit tested (connect.test.ts). Snippets follow the
// setup guides in apps/docs/setup-guides, one per framework.
import { sdkBaseUrl } from "./install";

export type ConnectLanguage = "python" | "node" | "java";

export interface FrameworkOption {
  id: string;
  label: string;
  language: ConnectLanguage;
  /** A mark in components/connect/framework-logo.tsx; frameworks without one show a code icon. */
  logo: string | null;
}

export const CONNECT_LANGUAGES: readonly { id: ConnectLanguage; label: string; logo: string }[] = [
  { id: "python", label: "Python", logo: "python" },
  { id: "node", label: "Node.js", logo: "nodedotjs" },
  { id: "java", label: "Java", logo: "openjdk" },
];

export const FRAMEWORKS: readonly FrameworkOption[] = [
  { id: "fastapi", label: "FastAPI", language: "python", logo: "fastapi" },
  { id: "django", label: "Django", language: "python", logo: "django" },
  { id: "flask", label: "Flask", language: "python", logo: "flask" },
  { id: "starlette", label: "Starlette", language: "python", logo: null },
  { id: "litestar", label: "Litestar", language: "python", logo: null },
  { id: "blacksheep", label: "BlackSheep", language: "python", logo: null },
  { id: "express", label: "Express", language: "node", logo: "express" },
  { id: "fastify", label: "Fastify", language: "node", logo: "fastify" },
  { id: "nestjs", label: "NestJS", language: "node", logo: "nestjs" },
  { id: "koa", label: "Koa", language: "node", logo: "koa" },
  { id: "hono", label: "Hono", language: "node", logo: "hono" },
  { id: "spring", label: "Spring", language: "java", logo: "spring" },
];

export const frameworksOf = (language: ConnectLanguage) => FRAMEWORKS.filter((f) => f.language === language);
export const frameworkOf = (id: string) => FRAMEWORKS.find((f) => f.id === id) ?? FRAMEWORKS[0];

/** The environment choices in step 1; "custom" takes a typed name. */
export const ENVIRONMENT_PRESETS = ["production", "staging", "development"] as const;
export const ENVIRONMENT_LABEL: Record<string, string> = { production: "Production", staging: "Staging", development: "Development", custom: "Custom…" };

const MAX_SLUG = 63;

/**
 * The app slug the ingest edge files `name` under (internal/controlplane/apps/normalize.go):
 * lowercase, runs of spaces, `-` and `_` become one dash, other characters dropped. Null when
 * nothing usable is left, which the edge refuses as invalid_app_name.
 */
export function appSlug(name: string): string | null {
  let out = "";
  let dash = false;
  for (const ch of name.trim().toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      out += ch;
      dash = false;
    } else if ((ch === "-" || ch === "_" || /\s/.test(ch)) && !dash && out.length > 0) {
      out += "-";
      dash = true;
    }
  }
  out = out.replace(/-+$/, "");
  if (out.length > MAX_SLUG) out = out.slice(0, MAX_SLUG).replace(/-+$/, "");
  return /^[a-z0-9][a-z0-9-]*$/.test(out) ? out : null;
}

/** An environment name the edge accepts (projects.EnvironmentPattern): lowercase letters, digits, `-`, `_`. */
export function isEnvironmentName(v: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,62}$/.test(v);
}

/** Where the SDKs send by default; the snippet names `base_url` only for another ingest. */
export const DEFAULT_SDK_BASE_URL = "https://ingest.apilens.ai/v1";

export interface ConnectSnippetInput {
  framework: string;
  /** The raw key, or a placeholder when the user cannot create one. */
  apiKey: string;
  appName: string;
  environment: string;
  ingestUrl: string;
}

export interface ConnectSnippet {
  /** One line to run (or, for Java, the dependency to add). */
  install: string;
  /** The file the code goes into. */
  file: string;
  code: string;
}

const q = (s: string) => JSON.stringify(s);

/** The install line and the code for `framework`, with the key, app name and environment filled in. */
export function connectSnippet({ framework, apiKey, appName, environment, ingestUrl }: ConnectSnippetInput): ConnectSnippet {
  const fw = frameworkOf(framework);
  const base = sdkBaseUrl(ingestUrl);
  const custom = base !== DEFAULT_SDK_BASE_URL;
  const key = q(apiKey);
  const app = q(appName);
  const env = q(environment);
  // Python clients built with ApiLensConfig (Flask, Starlette, Litestar, BlackSheep).
  const pyClient = `client = ApiLensClient(ApiLensConfig(api_key=${key}, environment=${env}${custom ? `, base_url=${q(base)}` : ""}))`;
  const nodeOpts = [`  apiKey: ${key},`, `  appId: ${app},`, `  environment: ${env},`, ...(custom ? [`  baseUrl: ${q(base)},`] : [])];
  switch (fw.id) {
    case "fastapi":
      return {
        install: 'pip install "apilenss[fastapi]"',
        file: "main.py",
        code: [
          "from apilens.fastapi import ApiLensMiddleware",
          "",
          "app.add_middleware(",
          "    ApiLensMiddleware,",
          `    api_key=${key},`,
          `    app_id=${app},`,
          `    env=${env},`,
          ...(custom ? [`    base_url=${q(base)},`] : []),
          ")",
        ].join("\n"),
      };
    case "django":
      return {
        install: 'pip install "apilenss[django]"',
        file: "settings.py",
        code: [
          "MIDDLEWARE = [",
          "    # ... your other middleware ...",
          '    "apilens.django.ApiLensDjangoMiddleware",  # keep last',
          "]",
          "",
          `APILENS_API_KEY = ${key}`,
          `APILENS_APP_ID = ${app}`,
          `APILENS_ENVIRONMENT = ${env}`,
          ...(custom ? [`APILENS_BASE_URL = ${q(base)}`] : []),
        ].join("\n"),
      };
    case "flask":
      return {
        install: 'pip install "apilenss[flask]"',
        file: "app.py",
        code: ["from apilens import ApiLensClient, ApiLensConfig", "from apilens.flask import instrument_flask", "", pyClient, `instrument_flask(app, client, app_id=${app})`].join("\n"),
      };
    case "starlette":
      return {
        install: 'pip install "apilenss[starlette]"',
        file: "app.py",
        code: ["from apilens import ApiLensClient, ApiLensConfig", "from apilens.starlette import instrument_app", "", pyClient, `instrument_app(app, client, app_id=${app})`].join("\n"),
      };
    case "litestar":
      return {
        install: 'pip install "apilenss[litestar]"',
        file: "app.py",
        code: [
          "from apilens import ApiLensClient, ApiLensConfig, ApiLensPlugin",
          "",
          pyClient,
          "",
          "app = Litestar(",
          "    route_handlers=[...],",
          `    plugins=[ApiLensPlugin(client=client, app_id=${app})],`,
          ")",
        ].join("\n"),
      };
    case "blacksheep":
      return {
        install: 'pip install "apilenss[blacksheep]"',
        file: "app.py",
        code: ["from apilens import ApiLensClient, ApiLensConfig", "from apilens.blacksheep import instrument_app", "", pyClient, `instrument_app(app, client, app_id=${app})`].join("\n"),
      };
    case "express":
      return {
        install: "npm install apilens-js-sdk",
        file: "app.js",
        code: ['import { useApiLens } from "apilens-js-sdk";', "", "useApiLens(app, {", ...nodeOpts, "});"].join("\n"),
      };
    case "fastify":
      return {
        install: "npm install apilens-js-sdk",
        file: "app.js",
        code: ['import { apiLensFastify } from "apilens-js-sdk/fastify";', "", "await app.register(apiLensFastify, {", ...nodeOpts, "});"].join("\n"),
      };
    case "nestjs":
      return {
        install: "npm install apilens-js-sdk",
        file: "app.module.ts",
        code: [
          'import { ApiLensModule } from "apilens-js-sdk/nestjs";',
          "",
          "@Module({",
          "  imports: [",
          "    ApiLensModule.forRoot({",
          ...nodeOpts.map((l) => `    ${l}`),
          "    }),",
          "  ],",
          "})",
          "export class AppModule {}",
        ].join("\n"),
      };
    case "koa":
      return {
        install: "npm install apilens-js-sdk",
        file: "app.js",
        code: ['import { apiLensKoa } from "apilens-js-sdk/koa";', "", "app.use(apiLensKoa({", ...nodeOpts, "}));"].join("\n"),
      };
    case "hono":
      return {
        install: "npm install apilens-js-sdk",
        file: "app.ts",
        code: ['import { instrumentHono } from "apilens-js-sdk/hono";', "", "instrumentHono(app, {", ...nodeOpts, "});"].join("\n"),
      };
    case "spring":
      return {
        install: "ai.apilens:apilens-java-sdk:0.1.0",
        file: "application.properties",
        code: [`apilens.api-key=${apiKey}`, `apilens.app-id=${appName}`, `apilens.environment=${environment}`, ...(custom ? [`apilens.base-url=${base}`] : [])].join("\n"),
      };
    default:
      return { install: "", file: "", code: "" };
  }
}

/** How often step 3 asks for the app's status, and when it starts showing the checklist. */
export const POLL_MS = 3_000;
export const STILL_WAITING_MS = 120_000;

/** What `GET /api/projects/<p>/connect-status?app=` answers when it worked. */
export interface ConnectStatusBody {
  app: { id: string; slug: string; name: string } | null;
  received: boolean;
  rejection: { reason: string; records: number } | null;
}

export type ConnectState = "starting" | "connected" | "still-waiting" | "refused" | "received";

/**
 * The status line of step 3. A first request wins over everything; a refusal of this app's name
 * comes next (the data is being dropped); an app that exists is connected; with nothing at all
 * for two minutes the checklist shows.
 */
export function connectState(body: ConnectStatusBody | null, elapsedMs: number): ConnectState {
  if (body?.received) return "received";
  if (body?.rejection) return "refused";
  if (body?.app) return "connected";
  return elapsedMs >= STILL_WAITING_MS ? "still-waiting" : "starting";
}

/** The status line's message and detail for `state`. */
export function connectStateText(state: ConnectState, app: string): { message: string; detail: string } {
  switch (state) {
    case "starting":
      return { message: `Waiting for ${app} to start`, detail: "Checks every 3 s" };
    case "connected":
      return { message: `${app} is connected`, detail: "Send it one request" };
    case "still-waiting":
      return { message: "Nothing has arrived yet", detail: "Check the list below" };
    case "refused":
      return { message: "Requests are being refused", detail: "" };
    case "received":
      return { message: "First request received", detail: `From ${app}` };
  }
}

/** The wizard's step in the URL (`?step=`). */
export type ConnectStep = "app" | "framework" | "install";
const STEPS: readonly ConnectStep[] = ["app", "framework", "install"];

/** Everything the wizard keeps in its URL. The key never goes in it. */
export interface ConnectParams {
  step: ConnectStep;
  /** The name as typed; its slug is what the SDK sends. */
  app: string;
  environment: string;
  framework: string;
}

type ParamSource = URLSearchParams | Record<string, string | string[] | undefined>;
const param = (src: ParamSource, k: string): string => {
  const v = src instanceof URLSearchParams ? src.get(k) : src[k];
  return (Array.isArray(v) ? v[0] : v) ?? "";
};

/**
 * The wizard's state from `?step=&app=&env=&fw=`, with every bad or missing part falling back: an
 * unknown step or a later step without a usable app name opens step "app"; an environment the edge
 * would refuse is production; an unknown framework is FastAPI.
 */
export function parseConnectParams(src: ParamSource): ConnectParams {
  const app = param(src, "app").slice(0, 100);
  const env = param(src, "env").trim();
  const fw = param(src, "fw");
  const asked = param(src, "step") as ConnectStep;
  const step = STEPS.includes(asked) && (asked === "app" || appSlug(app) !== null) ? asked : "app";
  return {
    step,
    app,
    environment: isEnvironmentName(env) ? env : "production",
    framework: FRAMEWORKS.some((f) => f.id === fw) ? fw : FRAMEWORKS[0].id,
  };
}

/** The wizard's URL for `p`: the step and environment always, the app once typed, the framework from step 2. */
export function connectQuery(p: ConnectParams): string {
  const q = new URLSearchParams({ step: p.step });
  if (p.app) q.set("app", p.app);
  q.set("env", p.environment);
  if (p.step !== "app" || p.framework !== FRAMEWORKS[0].id) q.set("fw", p.framework);
  return `?${q.toString()}`;
}
