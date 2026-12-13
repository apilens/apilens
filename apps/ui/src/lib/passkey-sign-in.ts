// What sign in does after a passkey attempt that did not sign anyone in (Figma C2–C6, K1–K5).
// Three entry points share it: the email field's autofill (conditional mediation, the user picked
// a passkey from the list), "Sign in with a passkey" (any account on this device, K1), and the
// prompt Continue opens for an account this device last signed in to with a passkey (K4).
//
// Client-safe: no server imports.

import { PASSKEY_ACCOUNT_MISMATCH, PASSKEY_CANCELLED, passkeyError } from "./auth/passkeys";
import type { RememberedAccount } from "./remembered-account";
import { sameAddress } from "./sso";

export type PasskeyVia = "autofill" | "button" | "prompt" | "verify";

/**
 * The notice over the field after a cancelled sheet: K3 after the button, K5 after Continue, K9
 * on the code page.
 */
export type PasskeyNotice = "button_cancelled" | "prompt_cancelled" | "verify_cancelled";

export const PASSKEY_NOTICES: Record<PasskeyNotice, string> = {
  button_cancelled: "No passkey was used. Enter your email to get a code, or try the passkey again.",
  prompt_cancelled: "Passkey cancelled. We haven’t sent a code yet.",
  verify_cancelled: "No passkey was used. The code we emailed still works.",
};

/**
 * Where a failed passkey attempt leaves sign in. It always stays on the page: a code is only ever
 * sent when the person asks for one, never while or because a passkey prompt was open.
 */
export interface PasskeyStep {
  /** Said under the field, or null. */
  message: string | null;
  /** Said over the field instead (a cancelled sheet), when set. */
  notice?: PasskeyNotice;
  /** Offer passkeys in the field's autofill again. */
  rearm: boolean;
  /** The passkey is gone from the account: drop this device's passkey shortcut for it. */
  forget?: boolean;
  /** K5: the primary becomes "Email me a code" for this address (nothing has been sent yet). */
  codeFirst?: boolean;
  /** K5: the passkey button reads "Try the passkey again" and reopens this account's passkey. */
  retry?: boolean;
}

/**
 * The next step after a failed passkey attempt with `code`:
 *
 * - autofill, passkey unknown (C4) or failed (C5): say so and offer the autofill again (the
 *   browser has already been told to forget an unknown one, through the Signal API). Any other
 *   autofill failure is no news to someone who has done nothing yet: stay quiet.
 * - button, cancelled (K3): nothing was sent and nothing is lost; one quiet notice, and both ways
 *   (the email, the passkey again) stay open. Any other failure says why under the field.
 * - prompt (Continue), cancelled (K5): no code has been sent, so say exactly that and let the
 *   person choose: "Email me a code" or "Try the passkey again". Refused (C5): the same choice,
 *   with why. Unknown (C4): the passkey is gone from the account, so forget the shortcut and offer
 *   the code (trying that passkey again would only fail again).
 * - prompt, offline or throttled (C6): not the passkey's fault; say so and keep the passkey route.
 * - verify, "Use a passkey instead" on the code page (K8): cancelled (K9), nothing is lost and
 *   the emailed code still works, so say exactly that; any other failure says why.
 */
export function afterPasskey(code: string, via: PasskeyVia): PasskeyStep {
  if (via === "autofill") {
    if (code === "passkey_unknown" || code === "passkey_failed") return { message: passkeyError(code), rearm: true };
    return { message: null, rearm: false };
  }
  if (via === "verify") {
    if (code === PASSKEY_CANCELLED) return { message: null, rearm: false, notice: "verify_cancelled" };
    return { message: passkeyError(code), rearm: false };
  }
  if (via === "button") {
    if (code === PASSKEY_CANCELLED) return { message: null, rearm: true, notice: "button_cancelled" };
    return { message: passkeyError(code), rearm: true };
  }
  if (code === "network_error" || code === "rate_limited") return { message: passkeyError(code), rearm: false };
  if (code === PASSKEY_CANCELLED) return { message: null, notice: "prompt_cancelled", rearm: true, codeFirst: true, retry: true };
  if (code === "passkey_unknown") return { message: passkeyError(code), rearm: true, forget: true, codeFirst: true };
  return { message: passkeyError(code), rearm: true, codeFirst: true, retry: true };
}

/**
 * Whether Continue opens a passkey for `address` instead of sending a code (K4): only when this
 * device remembers signing that account in with a passkey stored on this device. A passkey used
 * from a phone or a security key, or one remembered before that was known, gets the code: a
 * passkey sheet with nothing on it to pick only gets in the way. Never from anything the server
 * says, so Continue reveals nothing about which addresses have passkeys.
 */
export function passkeyFirst(
  address: string,
  device: readonly RememberedAccount[],
  { supported, failed }: { supported: boolean; failed: boolean },
): RememberedAccount | null {
  if (!supported || failed) return null;
  return device.find((a) => a.method === "passkey" && a.onDevice === true && sameAddress(a.email, address)) ?? null;
}

/**
 * What Continue does for an address after SSO (K4, K4b):
 *
 * - "prompt": this device remembers that account's passkey stored here: open it (email hint).
 * - "check": Chrome's Immediate UI mode can tell whether any passkey is stored on this device.
 *   Its dialog shows only when one is; otherwise the browser refuses at once, with nothing on
 *   screen, and the code is sent. A dismissed dialog reads the same (the browser does not say),
 *   so it sends the code too: the one place a closed passkey dialog leads to a code.
 * - "code": everyone else, and right after the person asked for the code.
 */
export type ContinueRoute = "prompt" | "check" | "code";

export function continueRoute(o: { remembered: boolean; immediate: boolean; codeNow: boolean; signup: boolean; failed: boolean }): ContinueRoute {
  if (o.codeNow || o.signup) return "code";
  if (o.remembered) return "prompt";
  return o.immediate && !o.failed ? "check" : "code";
}

/** K6's copy: the person typed `typed` and picked the passkey of `account`. */
export function mismatchCopy(typed: string, account: string) {
  return {
    title: `Sign in as ${account}?`,
    lead: `You typed ${typed}, but the passkey you picked is for ${account}.`,
    confirm: `Continue as ${account}`,
    code: `Email ${typed} a code instead`,
  };
}

/**
 * The K6 question for a failed passkey sign-in, or null: only when the server named another
 * account than the one typed (a passkey picked with nothing typed simply signs in).
 */
export function accountMismatch(res: { ok: false; code: string; email?: string }, typed: string | null | undefined): { typed: string; account: string } | null {
  if (res.code !== PASSKEY_ACCOUNT_MISMATCH || !res.email || !typed) return null;
  return { typed: typed.trim(), account: res.email };
}

/** K7's notice: `org` enforces single sign-on for `account`, so its passkey was refused. */
export function ssoPasskeyNotice(org: string, account: string): string {
  return `${org} requires single sign-on, so passkeys can’t be used for ${account}.`;
}

/** The chooser row's second line while it works (C2, C3), else when it was last used. */
export function pickStatus(pending: "passkey" | "code" | null, lastUsed: string): string {
  if (pending === "passkey") return "Waiting for your passkey…";
  if (pending === "code") return "Sending a code…";
  return `Last used ${lastUsed}`;
}

export { PASSKEY_CANCELLED };
