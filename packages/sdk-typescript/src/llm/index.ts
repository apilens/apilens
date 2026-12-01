/**
 * LLM call capture (ADR 0011). Port of the Python SDK's `apilens.client.llm`.
 *
 * Calls the app makes to an LLM provider (OpenAI, Azure OpenAI, Anthropic,
 * Gemini, Vertex, Bedrock, Mistral, Groq, OpenRouter, a LiteLLM proxy,
 * Ollama, ...) are read on the global `fetch` and on Node's `http`/`https`,
 * and sent to `POST /v1/llm-calls` with their tokens, model, latency and the
 * endpoint and consumer of the request that made them. The framework
 * middlewares turn this on; code outside a web request (a worker, a script)
 * calls `instrumentLlmCalls` itself. Prompts and completions are never read.
 */

import type { ApiLensClient } from "../client.js";
import { setRecorder } from "./context.js";
import { installFetchHook } from "./fetch.js";
import { instrumentHttpLlm } from "./http.js";
import { configureLlm } from "./settings.js";

export { job, MAX_LLM_CALLS_PER_REQUEST, setAgent, setConversation } from "./context.js";

// Before the app builds its provider clients: the OpenAI and Anthropic SDKs
// keep the `fetch` they find at construction. It passes calls straight
// through until `instrumentLlmCalls` runs.
installFetchHook();

/**
 * Capture the LLM calls this process makes, sent with `client` (calls
 * outside a request as `appId` in `environment`). Idempotent; the framework
 * middlewares call it. A no-op when the client's `captureLlmCalls` is off
 * (`APILENS_CAPTURE_LLM_CALLS=false`).
 */
export function instrumentLlmCalls(
  client: ApiLensClient,
  options: { appId?: string; environment?: string } = {},
): void {
  const config = client?.config;
  if (!config || config.captureLlmCalls === false) {
    return;
  }
  setRecorder(client, options.appId ?? config.appId, options.environment || config.environment);
  configureLlm({
    enabled: true,
    hosts: config.llmHosts,
    injectStreamUsage: config.injectStreamUsage,
  });
  // Explicit `captureLlmCalls: true` wins over the env var, as everywhere.
  installFetchHook(false);
  instrumentHttpLlm();
}
