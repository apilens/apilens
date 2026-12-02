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
import { type ContextStore, createContextStore } from "../runtime.js";
import type { LlmScope } from "./context.js";

/** Where finished calls go, and the per-client options that shape a call. */
export type Recorder = {
  client: ApiLensClient;
  appId: string;
  environment: string;
  injectStreamUsage: boolean;
};

export type LlmRegistry = {
  settings: {
    enabled: boolean;
    /** Extra hosts (`host` or `host:port`, lower case) -> provider, from every client. */
    hosts: Record<string, string>;
  };
  /** For calls outside a request: the last client instrumented. */
  recorder?: Recorder;
  /** The attribution context every copy reads and writes. */
  store?: ContextStore<LlmScope>;
  fetchInstalled: boolean;
  httpInstalled: boolean;
};

const KEY = Symbol.for("apilens.llm");

export function llmRegistry(): LlmRegistry {
  const g = globalThis as { [KEY]?: LlmRegistry };
  let registry = g[KEY];
  if (!registry) {
    registry = {
      settings: { enabled: false, hosts: {} },
      fetchInstalled: false,
      httpInstalled: false,
    };
    g[KEY] = registry;
  }
  return registry;
}

/** The shared attribution context, created on first use (after the Node builtins are registered). */
export function llmStore(): ContextStore<LlmScope> {
  const registry = llmRegistry();
  registry.store ??= createContextStore<LlmScope>();
  return registry.store;
}
