// What the sign-in column shows (Figma 78:557, identifier-first): the work email, a primary
// Continue, then "or" with "Sign in with a passkey" and Google, then one quiet action. Kept apart
// from the component so every combination can be checked without rendering.
//
// Client-safe: no server imports.

export interface SignInLayoutInput {
  /** `/sign-up` (87:1008) names its primary "Create account" and offers sign in instead. */
  mode?: "signin" | "signup";
  /** Identity's Google start URL is configured (D6 `115:11635` hides Google without it). */
  google: boolean;
  /** The browser can run WebAuthn at all (C7 `115:6310` hides the passkey button without it). */
  passkeys: boolean;
  /** The SSO lookup's answer for the typed address, or null while unknown or when there is none. */
  sso: { enforced: boolean } | null;
  /**
   * K5: Continue's passkey prompt for the typed address did not sign in and no code was sent.
   * `again`: the passkey is still worth another try (cancelled or refused, not gone).
   */
  passkeyCancelled?: { again: boolean } | null;
  /** K7: identity refused a passkey because the account's domain enforces SSO. */
  passkeyRefusedForSSO?: boolean;
}

export interface SignInLayout {
  /** The primary button's label. */
  primary: "Continue" | "Create account" | "Continue with SSO" | "Email me a code";
  /** The passkey button below "or" (78:557): any account's passkey on this device. */
  passkey: boolean;
  /** Its label: "Try the passkey again" reopens the typed account's passkey (K5). */
  passkeyLabel: "Sign in with a passkey" | "Try the passkey again";
  /** "Continue with Google" below "or". */
  google: boolean;
  /** The quiet action: "Email me a code instead", "New to APILens? Create an account" or "Already have an account? Sign in". */
  quiet: "email_code" | "create_account" | "sign_in";
}

/** Whether the column draws "or" above its secondary buttons: only when one of them shows. */
export const showsOr = (layout: SignInLayout): boolean => layout.passkey || layout.google;

/**
 * The column for the current state. Once the lookup finds SSO for the typed domain the column
 * switches to the SSO layout (76:86): the note under the field, "Continue with SSO", and no
 * Google or passkey button, since the organization's identity provider is the way in. Optional
 * SSO keeps "Email me a code instead"; enforced SSO (B1 `115:4522`) offers only account creation.
 * A passkey refused for an enforced SSO domain (K7) keeps the passkey button and Google below
 * "or": they may be for another account. After Continue's passkey prompt was cancelled (K5) the primary asks for the code, which has
 * not been sent, and the passkey button offers that passkey again. The email field's autofill
 * still offers passkeys whatever the layout.
 */
export function signInLayout({ mode = "signin", google, passkeys, sso, passkeyCancelled, passkeyRefusedForSSO }: SignInLayoutInput): SignInLayout {
  const elsewhere = mode === "signup" ? "sign_in" : "create_account";
  const passkeyLabel = "Sign in with a passkey";
  // K7: SSO is the way in for this address, but the other ways stay for another account.
  if (sso?.enforced && passkeyRefusedForSSO && mode === "signin") {
    return { primary: "Continue with SSO", passkey: passkeys, passkeyLabel, google, quiet: "create_account" };
  }
  if (sso) {
    return { primary: "Continue with SSO", passkey: false, passkeyLabel, google: false, quiet: sso.enforced ? elsewhere : "email_code" };
  }
  // Sign up offers no passkey: a passkey belongs to an account that already exists.
  if (mode === "signup") return { primary: "Create account", passkey: false, passkeyLabel, google, quiet: "sign_in" };
  if (passkeyCancelled) {
    return {
      primary: "Email me a code",
      passkey: passkeys,
      passkeyLabel: passkeyCancelled.again ? "Try the passkey again" : passkeyLabel,
      google,
      quiet: "create_account",
    };
  }
  return { primary: "Continue", passkey: passkeys, passkeyLabel, google, quiet: "create_account" };
}
