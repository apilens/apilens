// What the sign-in column shows (Figma 78:557, identifier-first): the work email, a primary
// Continue, then "or" and Google, then one quiet action. Kept apart from the component so every
// combination can be checked without rendering.
//
// Client-safe: no server imports.

export interface SignInLayoutInput {
  /** `/sign-up` (87:1008) names its primary "Create account" and offers sign in instead. */
  mode?: "signin" | "signup";
  /** Identity's Google start URL is configured (D6 `115:11635` hides "or" and Google without it). */
  google: boolean;
  /** The browser offers passkeys in the email field's autofill (conditional mediation). */
  passkeyAutofill: boolean;
  /** The SSO lookup's answer for the typed address, or null while unknown or when there is none. */
  sso: { enforced: boolean } | null;
}

export interface SignInLayout {
  /** The primary button's label. */
  primary: "Continue" | "Create account" | "Continue with SSO";
  /** The "Passkey" badge inside the email field: only where autofill can offer one (C7 `115:6310`). */
  passkeyBadge: boolean;
  /** "or" and "Continue with Google" under the primary button. */
  google: boolean;
  /** The quiet action: "Email me a code instead", "New to APILens? Create an account" or "Already have an account? Sign in". */
  quiet: "email_code" | "create_account" | "sign_in";
}

/**
 * The column for the current state. Once the lookup finds SSO for the typed domain the column
 * switches to the SSO layout (76:86): the note under the field, "Continue with SSO", and no
 * Google or passkey badge, since the organization's identity provider is the way in. Optional SSO
 * keeps "Email me a code instead"; enforced SSO (B1 `115:4522`) offers only account creation.
 */
export function signInLayout({ mode = "signin", google, passkeyAutofill, sso }: SignInLayoutInput): SignInLayout {
  const elsewhere = mode === "signup" ? "sign_in" : "create_account";
  if (sso) {
    return { primary: "Continue with SSO", passkeyBadge: false, google: false, quiet: sso.enforced ? elsewhere : "email_code" };
  }
  // Sign up never shows the badge: a passkey belongs to an account that already exists.
  if (mode === "signup") return { primary: "Create account", passkeyBadge: false, google, quiet: "sign_in" };
  return { primary: "Continue", passkeyBadge: passkeyAutofill, google, quiet: "create_account" };
}
