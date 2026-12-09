// What the sign-in column shows (Figma 78:557, identifier-first): the work email, a primary
// Continue, then "or" and Google, then one quiet action. Kept apart from the component so every
// combination can be checked without rendering.
//
// Client-safe: no server imports.

export interface SignInLayoutInput {
  /** Identity's Google start URL is configured (D6 `115:11635` hides "or" and Google without it). */
  google: boolean;
  /** The SSO lookup's answer for the typed address, or null while unknown or when there is none. */
  sso: { enforced: boolean } | null;
}

export interface SignInLayout {
  /** The primary button's label. */
  primary: "Continue" | "Continue with SSO";
  /** "or" and "Continue with Google" under the primary button. */
  google: boolean;
  /** The quiet action under everything: "Email me a code instead" or "New to APILens? Create an account". */
  quiet: "email_code" | "create_account";
}

export function signInLayout({ google, sso }: SignInLayoutInput): SignInLayout {
  return {
    primary: sso ? "Continue with SSO" : "Continue",
    google,
    quiet: sso && !sso.enforced ? "email_code" : "create_account",
  };
}
