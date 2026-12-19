// Project settings → Log policy: an app's application log policy (`GET|PUT /apps/{id}/log-policy`).
// The form's check and the sentences shown for the server's error codes. The server stays the
// authority; these only spare a round trip. Pure; safe in Client Components and Server Actions alike.
import type { LogDropRule, LogRow, NamedApp, PutLogPolicyRequest } from "./identity";
import { levelKey } from "./logs";
import type { SearchParams } from "./pagination";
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

/** The most drop rules an app may have, and the longest pattern, as the server enforces them. */
export const MAX_DROP_RULES = 50;
export const MAX_DROP_PATTERN_LEN = 256;

/** The rule kinds, with how each matches. */
export const DROP_KINDS: readonly { value: LogDropRule["kind"]; label: string; hint: string }[] = [
  { value: "logger", label: "Logger", hint: "A logger name; its child loggers match too (urllib3 also drops urllib3.connectionpool)." },
  { value: "message_exact", label: "Exact message", hint: "The whole message, as stored." },
  { value: "message_glob", label: "Message glob", hint: "The whole message where * matches any text; every other character is literal." },
];

/** What a rule shows as its kind. */
export function dropKindLabel(kind: string): string {
  return DROP_KINDS.find((k) => k.value === kind)?.label ?? kind;
}

export function dropKindHint(kind: string): string {
  return DROP_KINDS.find((k) => k.value === kind)?.hint ?? "";
}

export type DropCheck = { ok: true; rule: LogDropRule } | { ok: false; error: string };

/** Checks one rule before it is added to `existing`: a kind, a trimmed non-empty pattern, no repeat, room for it. Rules never apply to ERROR and above, so a rule has no level to pick. */
export function checkDropRule(input: { kind: string; pattern: string }, existing: readonly LogDropRule[]): DropCheck {
  const kind = DROP_KINDS.find((k) => k.value === input.kind)?.value;
  const pattern = input.pattern.trim();
  if (!kind) return { ok: false, error: "Pick what the rule matches." };
  if (!pattern) return { ok: false, error: "Enter what to drop." };
  if (new TextEncoder().encode(pattern).length > MAX_DROP_PATTERN_LEN) return { ok: false, error: `A pattern is at most ${MAX_DROP_PATTERN_LEN} bytes.` };
  if (existing.length >= MAX_DROP_RULES) return { ok: false, error: `An app has at most ${MAX_DROP_RULES} drop rules.` };
  if (existing.some((r) => r.kind === kind && r.pattern === pattern)) return { ok: false, error: "That rule is already in the list." };
  return { ok: true, rule: { kind, pattern } };
}

/** The exact-message rule a log would propose: its stored message, only when a rule can carry it unchanged (non-empty, untrimmed, within the pattern limit). */
function exactMessageRule(message: string): LogDropRule | null {
  const checked = checkDropRule({ kind: "message_exact", pattern: message }, []);
  return checked.ok && checked.rule.pattern === message ? checked.rule : null;
}

/** Whether a log row offers "Drop logs like this": below ERROR (ERROR and above are never dropped), for users who can edit the app's log policy, with a message a rule can carry. */
export function canDropLikeThis(log: Pick<LogRow, "level" | "severity_number" | "message">, canManage: boolean): boolean {
  if (!canManage) return false;
  const belowError = log.severity_number > 0 ? log.severity_number < 17 : levelKey(log.level) !== "error" && levelKey(log.level) !== "critical";
  return belowError && exactMessageRule(log.message) !== null;
}

/** The log policy of the log's app with its message proposed as an exact-message rule; null when the app is not in `apps` or no rule can carry the message. Nothing is saved by following it. */
export function dropLikeThisHref(project: string, apps: readonly NamedApp[], log: Pick<LogRow, "app_id" | "message">): string | null {
  const app = apps.find((a) => a.id === log.app_id);
  if (!app || !exactMessageRule(log.message)) return null;
  return `${logPolicyPath(project, app.slug)}&drop=${encodeURIComponent(log.message)}`;
}

/** The rule a settings URL proposes (`?drop=`), or null when it is absent or no rule can carry it. */
export function proposedDrop(search: SearchParams): LogDropRule | null {
  const raw = Array.isArray(search.drop) ? search.drop[0] : search.drop;
  return raw === undefined ? null : exactMessageRule(raw);
}

export type LogPolicyCheck = { ok: true; policy: PutLogPolicyRequest } | { ok: false; error: string };

/** Checks what a Server Action received: a minimum from TRACE to ERROR, or empty, and the drop rules, none of them scoped to ERROR or above. */
export function checkLogPolicy(input: unknown): LogPolicyCheck {
  const body = input && typeof input === "object" ? (input as { min_level?: unknown; drops?: unknown }) : {};
  const level = body.min_level;
  if (typeof level !== "string" || !LOG_MIN_LEVELS.some((l) => l.value === level)) return { ok: false, error: logPolicyError("invalid_request") };
  if (body.drops === undefined) return { ok: true, policy: { min_level: level } };
  if (!Array.isArray(body.drops) || body.drops.length > MAX_DROP_RULES) return { ok: false, error: logPolicyError("invalid_request") };
  const drops: LogDropRule[] = [];
  for (const raw of body.drops as { kind?: unknown; pattern?: unknown }[]) {
    if (!raw || typeof raw !== "object" || typeof raw.kind !== "string" || typeof raw.pattern !== "string") return { ok: false, error: logPolicyError("invalid_request") };
    const checked = checkDropRule({ kind: raw.kind, pattern: raw.pattern }, []);
    if (!checked.ok) return { ok: false, error: checked.error };
    drops.push(checked.rule);
  }
  return { ok: true, policy: { min_level: level, drops } };
}

/** The sentence the log policy page shows for an API error `code`. */
export function logPolicyError(code: string): string {
  switch (code) {
    case "invalid_request":
    case "validation_failed":
    case "bad_request":
      return "That policy wasn’t accepted. Pick a minimum from TRACE to ERROR and keep each rule non-empty: ERROR and above are always stored, so no rule can apply to them.";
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
