// What sign in does after a passkey attempt that did not sign anyone in (Figma C2–C6). Two
// entry points share it: the email field's autofill (conditional mediation, the user picked a
// passkey from the list) and the prompt Continue opens for an account this device last signed in
// to with a passkey (the chooser row, C2 the browser's own sheet).
//
// Client-safe: no server imports.

import { PASSKEY_CANCELLED, passkeyError } from "./auth/passkeys";

export type PasskeyVia = "autofill" | "prompt";

export type PasskeyStep =
  /** Go straight on to the emailed code; `forget` drops this device's passkey shortcut. */
  | { kind: "code"; forget: boolean }
  /** Stay on the page with `message` under the field (or the list); `rearm` offers autofill again. */
  | { kind: "stay"; message: string | null; rearm: boolean };

/**
 * The next step after a failed passkey attempt with `code`:
 *
 * - autofill, passkey unknown (C4) or failed (C5): say so and offer the autofill again (the
 *   browser has already been told to forget an unknown one, through the Signal API). Any other
 *   autofill failure is no news to someone who has done nothing yet: stay quiet.
 * - prompt, cancelled (C3) or refused: send the code at once, the next easiest way in. Unknown:
 *   the passkey is gone from the account, so also forget the shortcut.
 * - prompt, offline or throttled (C6): not the passkey's fault; say so and keep the passkey route.
 */
export function afterPasskey(code: string, via: PasskeyVia): PasskeyStep {
  if (via === "autofill") {
    if (code === "passkey_unknown" || code === "passkey_failed") return { kind: "stay", message: passkeyError(code), rearm: true };
    return { kind: "stay", message: null, rearm: false };
  }
  if (code === "network_error" || code === "rate_limited") return { kind: "stay", message: passkeyError(code), rearm: false };
  return { kind: "code", forget: code === "passkey_unknown" };
}

/** The chooser row's second line while it works (C2, C3), else when it was last used. */
export function pickStatus(pending: "passkey" | "code" | null, lastUsed: string): string {
  if (pending === "passkey") return "Waiting for your passkey…";
  if (pending === "code") return "Sending a code…";
  return `Last used ${lastUsed}`;
}

export { PASSKEY_CANCELLED };
