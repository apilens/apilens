/**
 * LLM call capture (ADR 0011). Port of the Python SDK's `apilens.client.llm`.
 *
 * Calls the app makes to an LLM provider (OpenAI, Azure OpenAI, Anthropic,
 * Gemini, Vertex, Bedrock, Mistral, Groq, OpenRouter, a LiteLLM proxy,
 * Ollama, ...) are read on the global `fetch` and on Node's `http`/`https`,
 * and sent to `POST /v1/llm-calls` with their tokens, model, latency and the
 * endpoint and consumer of the request that made them. The framework
 * middlewares turn this on; code outside a web request (a worker, a script)
 * calls `instrumentLlmCalls` itself. Prompts and completions are read only
 * with `captureLlmContent` on (P8.2, see content.ts).
 */

import type { ApiLensClient } from "../client.js";
import { loadEnvConfig } from "../env.js";
import { Redactor } from "../sanitize.js";
import { type Recorder, setRecorder } from "./context.js";
import { installFetchHook } from "./fetch.js";
import { instrumentHttpLlm } from "./http.js";
import { llmRegistry } from "./registry.js";
import { configureLlm } from "./settings.js";

let incompatibleLogged = false;

export { job, MAX_LLM_CALLS_PER_REQUEST, setAgent, setConversation } from "./context.js";

// Before the app builds its provider clients: the OpenAI and Anthropic SDKs
// keep the `fetch` they find at construction. It passes calls straight
// through until `instrumentLlmCalls` runs.
installFetchHook();

/**
 * Capture the LLM calls this process makes. Calls outside a request go to
 * `client` as `appId` in `environment` (the last client instrumented wins
 * for those); a request's calls go to the client of the middleware that
 * captured it. `llmHosts` add up across clients; `injectStreamUsage` is per
 * client. Idempotent; the framework middlewares call it. Returns the
 * recorder, or undefined when the client's `captureLlmCalls` is off
 * (`APILENS_CAPTURE_LLM_CALLS=false`). With the client's
 * `captureLlmContent` on, JSON tool arguments and results get the
 * `redactBodyFields` rules (default: `APILENS_REDACT_BODY_FIELDS`) on top of
 * the built-in ones; the middlewares pass their own.
 */
export function instrumentLlmCalls(
  client: ApiLensClient,
  options: {
    appId?: string;
    environment?: string;
    redactBodyFields?: ReadonlyArray<string | RegExp>;
    /** @internal The middleware's redactor. */
    redactor?: Redactor;
  } = {},
): Recorder | undefined {
  const config = client?.config;
  if (!config || config.captureLlmCalls === false) {
    return undefined;
  }
  if (llmRegistry().incompatible) {
    // Another release of the SDK in this process owns the shared state:
    // its shape is not ours to read, so this copy captures nothing.
    if (!incompatibleLogged) {
      incompatibleLogged = true;
      config.logger?.debug?.(
        "API Lens: another version of the SDK in this process holds the LLM capture state; " +
          "LLM calls are not captured by this copy",
      );
    }
    return undefined;
  }
  const captureContent = config.captureLlmContent === true;
  const recorder = setRecorder(
    client,
    options.appId ?? config.appId,
    options.environment || config.environment,
    config.injectStreamUsage === true,
    {
      capture: captureContent,
      redactor: captureContent ? contentRedactor(options) : undefined,
    },
  );
  configureLlm({ enabled: true, hosts: config.llmHosts });
  // Explicit `captureLlmCalls: true` wins over the env var, as everywhere.
  installFetchHook(false);
  instrumentHttpLlm();
  return recorder;
}

function contentRedactor(options: {
  redactBodyFields?: ReadonlyArray<string | RegExp>;
  redactor?: Redactor;
}): Redactor {
  if (options.redactor) {
    return options.redactor;
  }
  let bodyFields = options.redactBodyFields;
  if (!bodyFields) {
    try {
      bodyFields = loadEnvConfig().redactBodyFields;
    } catch {
      // An unreadable variable elsewhere: the built-in rules still apply.
    }
  }
  // An invalid pattern throws here, at startup, as in the middlewares.
  return new Redactor({ bodyFields });
}
