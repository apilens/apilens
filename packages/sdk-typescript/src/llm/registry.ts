/**
 * Process-wide LLM capture state, shared by every bundled copy of the SDK.
 *
 * tsup builds each entry point (root, express, fastify, koa, hono, nestjs)
 * as its own bundle, each with its own copy of this module. An app that
 * imports an adapter and the root loads two copies. They must still capture
 * a call once and share one attribution context, so the hook markers, the
 * settings, the recorder and the `AsyncLocalStorage` live on `globalThis`
 * under one `Symbol.for` key: the first copy creates them, the others reuse
 * them.
 * @internal
 */

import type { ApiLensClient } from "../client.js";
import {
  type ContextStore,
  createContextStore,
  hasAsyncContext,
  SyncContextStore,
} from "../runtime.js";
import type { Redactor } from "../sanitize.js";
import type { LlmScope, RecentCalls } from "./context.js";

/** Where finished calls go, and the per-client options that shape a call. */
export type Recorder = {
  client: ApiLensClient;
  appId: string;
  environment: string;
  injectStreamUsage: boolean;
  /** Attach the prompt messages and the reply (`captureLlmContent`). */
  captureContent?: boolean;
  /** The body-field rules applied to JSON tool arguments and results. */
  contentRedactor?: Redactor;
};

/**
 * Shape of the shared registry. A copy that finds another version (an SDK
 * of another release in the same process) leaves it alone and keeps its own
 * hooks off rather than misreading it.
 *
 * 2 (P8.2, one bump past the P7 shape with recent calls): recorders carry
 * the content capture setting and redactor, requests their sample decision
 * and the content they hold.
 */
export const REGISTRY_VERSION = 2;

export type LlmRegistry = {
  version: number;
  settings: {
    enabled: boolean;
    /** Extra hosts (`host` or `host:port`, lower case) -> provider, from every client. */
    hosts: Record<string, string>;
  };
  /** For calls outside a request: the last client instrumented. */
  recorder?: Recorder;
  /** The attribution context every copy reads and writes. */
  store?: ContextStore<LlmScope>;
  /** False while `store` is the synchronous fallback (no `AsyncLocalStorage` reachable yet). */
  storeAsync: boolean;
  httpInstalled: boolean;
  /** Trace id -> calls dispatched lately, for the cross-layer dedupe (see `context.ts`). */
  recent?: Map<string, RecentCalls>;
  /** Set on a copy's private registry when the shared one has another version. */
  incompatible?: boolean;
};

const KEY = Symbol.for("apilens.llm");

function fresh(): LlmRegistry {
  return {
    version: REGISTRY_VERSION,
    settings: { enabled: false, hosts: {} },
    storeAsync: false,
    httpInstalled: false,
  };
}

let incompatible: LlmRegistry | undefined;

export function llmRegistry(): LlmRegistry {
  const g = globalThis as { [KEY]?: LlmRegistry };
  const shared = g[KEY];
  if (!shared) {
    const registry = fresh();
    g[KEY] = registry;
    return registry;
  }
  if (typeof shared === "object" && shared.version === REGISTRY_VERSION) {
    return shared;
  }
  incompatible ??= { ...fresh(), incompatible: true };
  return incompatible;
}

/**
 * The shared attribution context, created on first use. A synchronous
 * fallback left by a copy that could not reach `AsyncLocalStorage` (a Hono
 * entry point on Node before 20.16) is replaced as soon as a copy can.
 */
export function llmStore(): ContextStore<LlmScope> {
  const registry = llmRegistry();
  if (!registry.store || (!registry.storeAsync && hasAsyncContext())) {
    const store = createContextStore<LlmScope>();
    registry.store = store;
    registry.storeAsync = !(store instanceof SyncContextStore);
  }
  return registry.store;
}
