/**
 * Process-wide LLM capture settings, set by `instrumentLlmCalls`. Until then
 * the `fetch` and `http` hooks pass every call straight through.
 * @internal
 */

import { processEnv } from "../runtime.js";

export const ENV_CAPTURE_LLM_CALLS = "APILENS_CAPTURE_LLM_CALLS";

export const llmSettings: {
  enabled: boolean;
  /** Extra hosts (`host` or `host:port`, lower case) -> provider. */
  hosts: Record<string, string>;
  injectStreamUsage: boolean;
} = { enabled: false, hosts: {}, injectStreamUsage: false };

export function configureLlm(options: {
  enabled: boolean;
  hosts?: Record<string, string> | null;
  injectStreamUsage?: boolean;
}): void {
  const hosts: Record<string, string> = {};
  for (const [host, provider] of Object.entries(options.hosts || {})) {
    if (host && provider) {
      hosts[String(host).trim().toLowerCase()] = String(provider).trim().toLowerCase();
    }
  }
  llmSettings.enabled = Boolean(options.enabled);
  llmSettings.hosts = hosts;
  llmSettings.injectStreamUsage = Boolean(options.injectStreamUsage);
}

/** False when `APILENS_CAPTURE_LLM_CALLS` is set to `0`/`false`/`no`/`off`. */
export function envLlmEnabled(): boolean {
  const raw = processEnv()[ENV_CAPTURE_LLM_CALLS];
  if (raw === undefined) {
    return true;
  }
  return !["0", "false", "no", "off", "disabled"].includes(raw.trim().toLowerCase());
}
