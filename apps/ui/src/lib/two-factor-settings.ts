// Security → Two-factor (#342): the copy and formatting behind the account's two-factor card and
// its dialogs (turn on with a QR code, backup codes shown once, turn off, regenerate). Identity
// stays the authority; these only shape what it answers. Pure; safe in Client Components and
// Server Actions alike.
import { zoned } from "./time-zone";

/** At or below this many unused backup codes the card suggests regenerating them. */
export const LOW_BACKUP_CODES = 3;

/** How many backup codes turning two-factor on (or regenerating them) hands out. */
export const BACKUP_CODE_TOTAL = 10;

/** File name of the backup codes download. */
export const BACKUP_CODES_FILE = "apilens-backup-codes.txt";

/** A six-digit authenticator code. */
export function isTotp(value: string): boolean {
  return /^[0-9]{6}$/.test(value);
}

/** The base32 secret in groups of four, easier to type into an authenticator app. */
export function groupSecret(secret: string): string {
  return (secret.replace(/[\s=]/g, "").toUpperCase().match(/.{1,4}/g) ?? []).join(" ");
}

/** "8 backup codes left" / "1 backup code left" / "No backup codes left". */
export function backupCodesLeft(n: number): string {
  if (n <= 0) return "No backup codes left";
  return `${n} backup ${n === 1 ? "code" : "codes"} left`;
}

export type RowTone = "neutral" | "ok" | "warn" | "error";

/** The badge on the Backup codes row: "8 of 10 left", warning at {@link LOW_BACKUP_CODES} or fewer, "None left" at 0. */
export function backupCodesBadge(n: number): { label: string; tone: RowTone } {
  if (n <= 0) return { label: "None left", tone: "error" };
  return { label: `${n} of ${BACKUP_CODE_TOTAL} left`, tone: n <= LOW_BACKUP_CODES ? "warn" : "neutral" };
}

/** The notice under the rows when backup codes run low or out; null while there are enough. */
export function backupCodesNotice(n: number): { tone: "warn" | "error"; text: string } | null {
  if (n <= 0) return { tone: "error", text: "You’ve used every backup code. If you lose your phone you can’t sign in. Make new ones now." };
  if (n > LOW_BACKUP_CODES) return null;
  return { tone: "warn", text: `Only ${n} backup ${n === 1 ? "code" : "codes"} left. Make new ones so you can still sign in if you lose your phone.` };
}

/** What turning two-factor off changes, before it is confirmed. */
export function turnOffWarning(codesLeft: number): string {
  const codes = codesLeft > 0 ? `your ${codesLeft} backup ${codesLeft === 1 ? "code" : "codes"}` : "your backup codes";
  return `Signing in will only need your email or passkey again, and ${codes} ${codesLeft === 1 ? "stops" : "stop"} working.`;
}

/** The Authenticator app row's line: what turning it on does, or since when it is on. */
export function authenticatorLine(enabled: boolean, confirmedAt: string | null, tz: string, locale?: string): string {
  if (!enabled) return "Each sign-in asks for a 6-digit code from an app like 1Password, Google Authenticator or Authy.";
  const since = enabledSince(confirmedAt, tz, locale);
  return `${since ? `On ${since}. ` : ""}Signing in asks for a code from your app.`;
}

const SINCE: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

/**
 * "since 4 Nov 2026" for the card, the day in `tz`; empty for a missing or bad date. One fixed
 * locale by default, so the server render and the browser agree (the runtime's own locale made
 * them differ: "10 Dec 2026" against "Dec 10, 2026", a hydration error).
 */
export function enabledSince(iso: string | null, tz: string, locale = "en-GB"): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return `since ${zoned(locale, SINCE, tz).format(t)}`;
}

/**
 * The `.txt` someone downloads with their backup codes: what they are, whose they are, when they
 * were made, then one code per line.
 */
export function backupCodesText(codes: readonly string[], email: string | null, at: Date = new Date()): string {
  const lines = [
    "APILens backup codes",
    ...(email ? [`Account: ${email}`] : []),
    // The file is an export: its date stays the ISO (UTC) day.
    `Generated: ${at.toISOString().slice(0, 10)}`,
    "",
    "Each code signs you in once if you can't use your authenticator app.",
    "Generating new codes makes these stop working.",
    "",
    ...codes,
    "",
  ];
  return lines.join("\n");
}

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page the Print button prints: the same words as the `.txt`, in a monospaced block. */
export function backupCodesPrintHtml(codes: readonly string[], email: string | null, at: Date = new Date()): string {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>APILens backup codes</title>",
    "<style>body{margin:48px;font:14px/1.6 ui-monospace,Menlo,monospace;color:#000}pre{margin:0;white-space:pre-wrap}</style>",
    `</head><body><pre>${escapeHtml(backupCodesText(codes, email, at))}</pre></body></html>`,
  ].join("");
}

/**
 * What the setup code step says after a wrong code. The first miss is "Wrong code"; from the
 * second on, the likelier cause is a code that ran out or a phone clock that is off, so it says
 * that and offers the clock hint.
 */
export function setupCodeError(code: string, misses: number): { text: string; clock: boolean } {
  if (code === "invalid_totp" && misses >= 2) {
    return { text: "That code has run out. Codes change every 30 seconds; enter the one showing now.", clock: true };
  }
  return { text: twoFactorSettingsError(code), clock: false };
}

/** The sentence a dialog shows for an identity error code (sentence case, no exclamation marks). */
export function twoFactorSettingsError(code: string, backup = false): string {
  switch (code) {
    case "invalid_totp":
      return backup ? "That backup code didn’t work. Check it, or use your authenticator app." : "Wrong code. Enter the current code from your authenticator app.";
    case "validation_failed":
    case "invalid_request":
      return backup ? "Enter a backup code like abcd-1234." : "Enter the 6-digit code from your authenticator app.";
    case "reauth_required":
      return "Confirm it’s you to set up two-factor authentication. Try again.";
    case "already_enabled":
      return "Two-factor authentication is already on. It was finished in another tab or on another device.";
    case "pending_replaced":
      return "Setup was started again in another tab, so this QR code no longer works. Close this one and finish in the other tab.";
    case "not_enabled":
      return "Two-factor authentication is already off.";
    case "two_factor_required":
      return "Your organization requires two-factor authentication, so it can’t be turned off. You can replace the app instead.";
    case "rate_limited":
      return "Too many attempts. Wait a minute and try again.";
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again.";
  }
}
