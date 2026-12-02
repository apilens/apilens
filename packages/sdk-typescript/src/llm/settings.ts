/**
 * Process-wide LLM capture settings, set by `instrumentLlmCalls`. Until then
 * the `fetch` and `http` hooks pass every call straight through. Shared by
 * every bundled copy of the SDK (see registry.ts).
 * @internal
 */

import { processEnv } from "../runtime.js";
import { llmRegistry } from "./registry.js";

export const ENV_CAPTURE_LLM_CALLS = "APILENS_CAPTURE_LLM_CALLS";

export const llmSettings = llmRegistry().settings;

/**
 * Turn capture on (or off) and add `hosts` to the extra LLM hosts. Hosts
 * from every client are kept: they say which calls are LLM calls, for the
 * whole process.
 */
export function configureLlm(options: {
  enabled: boolean;
  hosts?: Record<string, string> | null;
}): void {
  for (const [host, provider] of Object.entries(options.hosts || {})) {
    if (host && provider) {
      llmSettings.hosts[String(host).trim().toLowerCase()] = String(provider).trim().toLowerCase();
    }
  }
  llmSettings.enabled = Boolean(options.enabled);
}

/** Back to the state before any `instrumentLlmCalls` (tests). */
export function resetLlmSettings(): void {
  llmSettings.enabled = false;
  llmSettings.hosts = {};
}

/** False when `APILENS_CAPTURE_LLM_CALLS` is set to `0`/`false`/`no`/`off`. */
export function envLlmEnabled(): boolean {
  const raw = processEnv()[ENV_CAPTURE_LLM_CALLS];
  if (raw === undefined) {
    return true;
  }
  return !["0", "false", "no", "off", "disabled"].includes(raw.trim().toLowerCase());
}
