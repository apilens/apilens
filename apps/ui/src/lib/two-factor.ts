// Browser side of `POST /api/auth/2fa/exchange` (#320): finishes a sign-in that answered
// `2fa_required` with a code from the authenticator app or a backup code, and turns the Route
// Handler's answer into something the two-factor step can render. The pre-auth token never
// reaches the browser: it waits in its httpOnly cookie and the Route Handler reads it there.
// Client-safe: no server imports.

import { normaliseCode } from "./code-input";
import { LOW_BACKUP_CODES, isTotp } from "./two-factor-settings";

/** Wrong second factors identity tolerates per pending sign-in (`identity.PreAuthMaxAttempts`). */
export const MAX_TWO_FACTOR_ATTEMPTS = 5;

/** Why the two-factor step sends the browser back to sign-in (a `?reason=` notice there). */
export type StartOverReason = "2fa_locked" | "2fa_expired";

/** A same-origin path, or null (never an open redirect). */
function localPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  return value;
}

/**
 * `/sign-in` with the notice saying why the pending sign-in ended (locked after the fifth wrong
 * code, or expired), carrying `next` so the new sign-in lands where the first one was going.
 */
export function startOverPath(reason: StartOverReason, next?: string | null): string {
  const q = new URLSearchParams({ reason });
  const target = localPath(next);
  if (target && target !== "/") q.set("next", target);
  return `/sign-in?${q}`;
}

/** `/sign-in`, carrying a same-origin `next`: the "Sign in again" of a timed-out step (T11). */
export function signInAgainPath(next?: string | null): string {
  const target = localPath(next);
  return target && target !== "/" ? `/sign-in?${new URLSearchParams({ next: target })}` : "/sign-in";
}

export type TwoFactorProof = { code: string } | { backup_code: string };

export type TwoFactorResult =
  /** Signed in: the session cookie is set, go to `next`. After a backup code, how many are left. */
  | { kind: "signed_in"; next: string; backupCodesLeft?: number }
  /** Wrong code or backup code. */
  | { kind: "invalid_code" }
  /** A right authenticator code that already signed in once (T6): wait for the next one. */
  | { kind: "code_used" }
  /** One of the account's backup codes, already spent (W4). */
  | { kind: "backup_code_used" }
  /** The fifth wrong one: identity dropped the pending sign-in, start over. */
  | { kind: "too_many_attempts" }
  /** The pending sign-in is gone (expired after 5 minutes, used, or never set in this browser). */
  | { kind: "expired" }
  /** No answer: the browser is offline, or identity is unreachable behind the Route Handler. */
  | { kind: "network" }
  /** Any other refusal, by stable `code`. */
  | { kind: "error"; code: string };

const ENDPOINT = "/api/auth/2fa/exchange";
const STATUS_ENDPOINT = "/api/auth/2fa/status";

/** Codes the Route Handler answers when identity itself could not be reached. */
const UNREACHABLE = new Set(["network_error", "timeout", "unavailable", "http_502", "http_503", "http_504"]);
/** Codes that mean there is no pending sign-in to finish. */
const EXPIRED = new Set(["invalid_token", "2fa_session_expired"]);

/** Keeps the digits of a typed or pasted authenticator code, at most six. */
export function cleanTotp(value: string): string {
  return normaliseCode(value);
}

/**
 * Formats a typed or pasted backup code as `xxxx-xxxx`: letters and digits only, lower case, the
 * dash inserted after the fourth. Identity ignores case, dashes and spaces anyway.
 */
export function cleanBackupCode(value: string): string {
  const raw = value.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  return raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

/** A complete backup code (`xxxx-xxxx`). */
export function isBackupCode(value: string): boolean {
  return /^[a-z0-9]{4}-[a-z0-9]{4}$/.test(value);
}

/**
 * The fresh second factor a settings change sends (turn off, make new backup codes), checked:
 * exactly one well-formed `code` (six digits) or `backup_code` (`xxxx-xxxx`), with `backup`
 * saying which. Anything else (a Server Action is a public endpoint) is null; `backup` on the
 * refusal says which wording its error needs.
 */
export function secondFactorProof(input: unknown): { ok: true; backup: boolean; proof: TwoFactorProof } | { ok: false; backup: boolean } {
  if (typeof input !== "object" || input === null) return { ok: false, backup: false };
  const backup = "backup_code" in input;
  if (backup === "code" in input) return { ok: false, backup };
  const value = backup ? (input as { backup_code: unknown }).backup_code : (input as { code: unknown }).code;
  if (typeof value !== "string" || !(backup ? isBackupCode(value) : isTotp(value))) return { ok: false, backup };
  return { ok: true, backup, proof: backup ? { backup_code: value } : { code: value } };
}

/**
 * Spends the proof on the pending sign-in; `trust_browser` also asks to skip the step on this
 * browser for 30 days (T12). Never throws: transport failures come back as `{kind: "network"}`.
 */
export async function exchangeTwoFactor(
  proof: TwoFactorProof & { trust_browser?: boolean },
  fetcher: typeof fetch = fetch,
): Promise<TwoFactorResult> {
  let res: Response;
  try {
    res = await fetcher(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(proof),
    });
  } catch {
    return { kind: "network" };
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // A proxy error page or empty body: fall through on the status alone.
  }

  if (res.ok && body.ok === true) {
    const next = localPath(body.next) ?? "/";
    const left = body.backup_codes_remaining;
    return typeof left === "number" && Number.isInteger(left) && left >= 0
      ? { kind: "signed_in", next, backupCodesLeft: left }
      : { kind: "signed_in", next };
  }

  const code = typeof body.code === "string" && body.code !== "" ? body.code : `http_${res.status}`;
  if (code === "invalid_code" || code === "code_used" || code === "backup_code_used" || code === "too_many_attempts") {
    return { kind: code };
  }
  if (EXPIRED.has(code)) return { kind: "expired" };
  if (UNREACHABLE.has(code)) return { kind: "network" };
  return { kind: "error", code };
}

/** An account recovery the signing-in user already asked for (R5). */
export interface PendingRecovery {
  ready: boolean;
  /** Milliseconds since the epoch. */
  readyAt: number;
}

function pendingRecovery(value: unknown): PendingRecovery | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const at = typeof v.ready_at === "string" ? Date.parse(v.ready_at) : Number.NaN;
  if ((v.status !== "pending" && v.status !== "ready") || Number.isNaN(at)) return undefined;
  return { ready: v.status === "ready", readyAt: at };
}

const RECOVERY_WHEN: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

/** R5's notice: two-factor is still fully on while a recovery waits, and when that ends. */
export function recoveryPendingMessage(r: PendingRecovery, timeZone?: string): string {
  if (r.ready) return "Account recovery is ready. Finish it from the link we emailed you, or sign in with a code as usual.";
  const when = new Intl.DateTimeFormat("en-GB", { ...RECOVERY_WHEN, timeZone }).format(r.readyAt);
  return `Account recovery is pending. Two-factor turns off after ${when}, from the link we email you.`;
}

/** Where the pending sign-in stands when the page loads. */
export type TwoFactorStatus =
  /**
   * It can still finish: what identity still allows, seconds until it times out, and whether
   * "trust this browser" may be offered.
   */
  | { kind: "active"; attemptsLeft: number; expiresIn: number; trustAllowed: boolean; recovery?: PendingRecovery }
  /** This browser is trusted (T12): the session cookie is set, go to `next`. */
  | { kind: "signed_in"; next: string }
  /** It timed out, was used or ran out of attempts (T11). */
  | { kind: "expired" }
  /** No answer (offline, identity down): show the form; the exchange will tell. */
  | { kind: "unknown" };

/** Asks the Route Handler whether the pending sign-in can still finish. Never throws. */
export async function checkTwoFactor(fetcher: typeof fetch = fetch): Promise<TwoFactorStatus> {
  try {
    const res = await fetcher(STATUS_ENDPOINT, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
    });
    const body: unknown = await res.json();
    if (!res.ok || !body || typeof body !== "object") return { kind: "unknown" };
    const b = body as Record<string, unknown>;
    if (b.status === "expired") return { kind: "expired" };
    if (b.status === "signed_in") return { kind: "signed_in", next: localPath(b.next) ?? "/" };
    if (b.status !== "active") return { kind: "unknown" };
    const attemptsLeft = typeof b.attempts_left === "number" && b.attempts_left > 0 ? b.attempts_left : MAX_TWO_FACTOR_ATTEMPTS;
    const expiresIn = typeof b.expires_in === "number" && b.expires_in > 0 ? b.expires_in : 0;
    const recovery = pendingRecovery(b.recovery);
    return {
      kind: "active",
      attemptsLeft: Math.min(attemptsLeft, MAX_TWO_FACTOR_ATTEMPTS),
      expiresIn,
      trustAllowed: b.trust_allowed === true,
      ...(recovery ? { recovery } : {}),
    };
  } catch {
    return { kind: "unknown" };
  }
}

/** Inline copy for a wrong code, counting what identity still allows. */
export function wrongTwoFactorMessage(backup: boolean, attemptsLeft: number): string {
  const wrong = backup ? "That backup code didn’t work." : "Wrong code.";
  if (attemptsLeft <= 0) return wrong;
  return `${wrong} ${attemptsLeft} ${attemptsLeft === 1 ? "attempt" : "attempts"} left.`;
}

/** Wrong authenticator codes in a row after which the step suspects the phone's clock (T5). */
export const CLOCK_HINT_AFTER = 2;

/** A notice under the code: the last attempt is coming (T4), or the phone's clock may be off (T5). */
export type TwoFactorHint = "last_attempt" | "clock";

/**
 * Which notice the step shows after a refusal, if any. `left` is what identity still allows,
 * `streak` the wrong authenticator codes in a row. The last-attempt warning wins: it is the one
 * that changes what to do next.
 */
export function twoFactorHint({ backup, left, streak }: { backup: boolean; left: number; streak: number }): TwoFactorHint | null {
  if (left === 1) return "last_attempt";
  if (!backup && streak >= CLOCK_HINT_AFTER) return "clock";
  return null;
}

/** Copy of the T4 warning; the authenticator form adds a "use a backup code" action after it. */
export function lastAttemptMessage(backup: boolean): string {
  return backup
    ? "One more wrong code and you’ll need to sign in again."
    : "One more wrong code and you’ll need to sign in again. Not sure?";
}

/** Copy of the T5 hint. */
export const CLOCK_HINT_MESSAGE =
  "Codes keep failing? Your phone’s clock may be off. Turn on automatic date and time, then enter the newest code.";

/** Inline copy for an authenticator code that already signed in (T6), counting what is left. */
export function usedTwoFactorMessage(attemptsLeft: number): string {
  const used = "That code was just used. Wait for the next one in your app.";
  if (attemptsLeft <= 0) return used;
  return `${used} ${attemptsLeft} ${attemptsLeft === 1 ? "attempt" : "attempts"} left.`;
}

/** Inline copy for a backup code that was already spent (W4), counting what is left. */
export function spentBackupCodeMessage(attemptsLeft: number): string {
  const spent = "That code was already used. Each code works once.";
  if (attemptsLeft <= 0) return spent;
  return `${spent} ${attemptsLeft} ${attemptsLeft === 1 ? "attempt" : "attempts"} left.`;
}

/**
 * The reminder shown once, between a backup-code sign-in and landing: `low` with
 * `LOW_BACKUP_CODES` or fewer left (W5), `none` after the last one (W6), else nothing.
 */
export function backupCodesReminder(left: number | undefined): "low" | "none" | null {
  if (left === undefined) return null;
  if (left <= 0) return "none";
  return left <= LOW_BACKUP_CODES ? "low" : null;
}

/** Where "Use a passkey" on the two-factor step sends the assertion (it also ends the pending sign-in). */
export const TWO_FACTOR_PASSKEY_PATH = "/api/auth/2fa/passkey";

/** Copy for a passkey that did not get past the two-factor step (P2, P3). */
export function twoFactorPasskeyMessage(code: string): string {
  switch (code) {
    case "cancelled":
      return "Passkey sign-in was cancelled.";
    case "passkey_unknown":
      return "That passkey isn’t set up for this account. Use a code from your authenticator app instead.";
    case "passkey_failed":
      return "That passkey didn’t work. Use a code from your authenticator app instead.";
    case "rate_limited":
      return "Too many attempts. Try again in a moment.";
    case "network_error":
      return TWO_FACTOR_NETWORK_MESSAGE;
    default:
      return "Couldn’t sign in with a passkey right now. Use a code from your authenticator app instead.";
  }
}

/** Whether a passkey failure is worth retrying as is (P2), or points to a code instead (P3). */
export function passkeyRetryable(code: string): boolean {
  return code === "cancelled" || code === "network_error" || code === "rate_limited";
}

/** Inline copy when the code could not be checked for lack of a connection. */
export const TWO_FACTOR_NETWORK_MESSAGE = "We couldn’t reach APILens. Check your connection and try again.";

/** Inline copy for any other refusal (sentence case, no exclamation marks). */
export function twoFactorErrorMessage(code: string, backup: boolean): string {
  switch (code) {
    case "validation_failed":
    case "invalid_request":
      return backup ? "Enter a backup code like abcd-1234." : "Enter the 6-digit code from your authenticator app.";
    default:
      return "Something went wrong checking your code. Try again.";
  }
}
