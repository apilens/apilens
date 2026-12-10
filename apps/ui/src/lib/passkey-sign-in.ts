// What sign in does after a passkey attempt that did not sign anyone in (Figma C2–C6, K1–K5).
// Three entry points share it: the email field's autofill (conditional mediation, the user picked
// a passkey from the list), "Sign in with a passkey" (any account on this device, K1), and the
// prompt Continue opens for an account this device last signed in to with a passkey (K4).
//
// Client-safe: no server imports.

import { PASSKEY_CANCELLED, passkeyError } from "./auth/passkeys";
import type { RememberedAccount } from "./remembered-account";
import { sameAddress } from "./sso";

export type PasskeyVia = "autofill" | "button" | "prompt";

/** The notice over the field after a cancelled sheet: K3 after the button. */
export type PasskeyNotice = "button_cancelled";

export const PASSKEY_NOTICES: Record<PasskeyNotice, string> = {
  button_cancelled: "No passkey was used. Enter your email to get a code, or try the passkey again.",
};

export type PasskeyStep =
  /** Go straight on to the emailed code; `forget` drops this device's passkey shortcut. */
  | { kind: "code"; forget: boolean }
  /**
   * Stay on the page with `message` under the field, or `notice` over it; `rearm` offers autofill
   * again.
   */
  | { kind: "stay"; message: string | null; rearm: boolean; notice?: PasskeyNotice };

/**
 * The next step after a failed passkey attempt with `code`:
 *
 * - autofill, passkey unknown (C4) or failed (C5): say so and offer the autofill again (the
 *   browser has already been told to forget an unknown one, through the Signal API). Any other
 *   autofill failure is no news to someone who has done nothing yet: stay quiet.
 * - button, cancelled (K3): nothing was sent and nothing is lost; one quiet notice, and both ways
 *   (the email, the passkey again) stay open. Any other failure says why under the field.
 * - prompt, cancelled (C3) or refused: send the code at once, the next easiest way in. Unknown:
 *   the passkey is gone from the account, so also forget the shortcut.
 * - prompt, offline or throttled (C6): not the passkey's fault; say so and keep the passkey route.
 */
export function afterPasskey(code: string, via: PasskeyVia): PasskeyStep {
  if (via === "autofill") {
    if (code === "passkey_unknown" || code === "passkey_failed") return { kind: "stay", message: passkeyError(code), rearm: true };
    return { kind: "stay", message: null, rearm: false };
  }
  if (via === "button") {
    if (code === PASSKEY_CANCELLED) return { kind: "stay", message: null, rearm: true, notice: "button_cancelled" };
    return { kind: "stay", message: passkeyError(code), rearm: true };
  }
  if (code === "network_error" || code === "rate_limited") return { kind: "stay", message: passkeyError(code), rearm: false };
  return { kind: "code", forget: code === "passkey_unknown" };
}

/**
 * Whether Continue opens a passkey for `address` instead of sending a code (K4): only when this
 * device remembers signing that account in with a passkey. Never from anything the server says,
 * so Continue reveals nothing about which addresses have passkeys.
 */
export function passkeyFirst(
  address: string,
  device: readonly RememberedAccount[],
  { supported, failed }: { supported: boolean; failed: boolean },
): RememberedAccount | null {
  if (!supported || failed) return null;
  return device.find((a) => a.method === "passkey" && sameAddress(a.email, address)) ?? null;
}

/** The chooser row's second line while it works (C2, C3), else when it was last used. */
export function pickStatus(pending: "passkey" | "code" | null, lastUsed: string): string {
  if (pending === "passkey") return "Waiting for your passkey…";
  if (pending === "code") return "Sending a code…";
  return `Last used ${lastUsed}`;
}

export { PASSKEY_CANCELLED };
