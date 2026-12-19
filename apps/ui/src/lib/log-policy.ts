// Project settings → Log policy: an app's application log policy (`GET|PUT /apps/{id}/log-policy`).
// The form's check and the sentences shown for the server's error codes. The server stays the
// authority; these only spare a round trip. Pure; safe in Client Components and Server Actions alike.
import type { PutLogPolicyRequest } from "./identity";
import { projectHref } from "./routes";

/** The section of project settings that edits log policies. */
export const LOG_POLICY_SECTION = "log-policy";

/** `/project/<project>/settings/log-policy`, on `app` when given. */
export function logPolicyPath(project: string, app?: string): string {
  const base = projectHref(project, "settings", LOG_POLICY_SECTION);
  return app ? `${base}?app=${encodeURIComponent(app)}` : base;
}

/** How long until ingest applies a saved policy: the edge's app cache TTL (`ingest.app_cache_ttl`). */
export const LOG_POLICY_APPLIES_WITHIN = "about a minute";

/** The minimums a policy may set, lowest first. ERROR and above are always stored, so nothing above ERROR is offered. */
export const LOG_MIN_LEVELS: readonly { value: string; label: string }[] = [
  { value: "", label: "Store every line" },
  { value: "TRACE", label: "TRACE and above" },
  { value: "DEBUG", label: "DEBUG and above" },
  { value: "INFO", label: "INFO and above" },
  { value: "WARNING", label: "WARNING and above" },
  { value: "ERROR", label: "ERROR and above" },
];

/** The label of a stored minimum. */
export function minLevelLabel(minLevel: string): string {
  return LOG_MIN_LEVELS.find((l) => l.value === minLevel)?.label ?? minLevel;
}

export type LogPolicyCheck = { ok: true; policy: PutLogPolicyRequest } | { ok: false; error: string };

/** Checks what a Server Action received: a minimum from TRACE to ERROR, or empty. */
export function checkLogPolicy(input: unknown): LogPolicyCheck {
  const level = input && typeof input === "object" ? (input as { min_level?: unknown }).min_level : undefined;
  if (typeof level !== "string" || !LOG_MIN_LEVELS.some((l) => l.value === level)) return { ok: false, error: logPolicyError("invalid_request") };
  return { ok: true, policy: { min_level: level } };
}

/** The sentence the log policy page shows for an API error `code`. */
export function logPolicyError(code: string): string {
  switch (code) {
    case "invalid_request":
    case "validation_failed":
    case "bad_request":
      return "That minimum level wasn’t accepted. Pick a level from TRACE to ERROR: ERROR and above are always stored.";
    case "forbidden":
      return "Only project admins can change the log policy.";
    case "not_found":
      return "This app no longer exists, or you’re no longer a member of its project.";
    case "authz_unavailable":
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}
