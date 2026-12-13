// `/verify` in a tab that is left open, or beside another tab (Figma V20 115:5160, V21 115:5227).
// Pure, so the timing and the storage match are unit-tested; the page wires them to
// `visibilitychange` and the `storage` event.

import { CODE_TTL_MINUTES } from "./email-verify";
import { REMEMBERED_ACCOUNT_KEY } from "./remembered-account";

/** How long after it was sent a code stops working (`emailauth.TTL`). */
export const CODE_TTL_MS = CODE_TTL_MINUTES * 60 * 1000;

/**
 * Whether the code sent at `sentAt` (epoch ms: the page load, or the last resend) has expired by
 * `now`. The page then says so up front instead of letting a typed code fail.
 */
export function codeStale(sentAt: number, now: number): boolean {
  return now - sentAt >= CODE_TTL_MS;
}

/** The warning when a tab comes back after its code expired (V20). */
export const STALE_MESSAGE = "This code expired while you were away. Send a new one to continue.";

/**
 * Whether a `storage` event from another tab says `email` just signed in there: the remembered
 * account (written after every finished sign-in) now names it. The stored shape is read loosely
 * (one account or a list), so only an address match counts.
 */
export function signedInElsewhere(key: string | null, newValue: string | null, email: string): boolean {
  if (key !== REMEMBERED_ACCOUNT_KEY || !newValue || !email) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(newValue);
  } catch {
    return false;
  }
  const want = email.trim().toLowerCase();
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.some(
    (e) => typeof e === "object" && e !== null && typeof (e as { email?: unknown }).email === "string" && (e as { email: string }).email.toLowerCase() === want,
  );
}
