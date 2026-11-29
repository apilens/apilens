// Which optional sign-in buttons the sign-in and sign-up pages show (#312). An emailed code and a
// passkey work on every deployment; SSO follows `GET /api/v1/auth/providers`, so a deployment with
// no organization connection never renders a button that cannot work.
//
// Google and GitHub are gone, API and all: the product offers a passkey, SSO and an emailed code,
// so no third party learns who signs in.
//
// Client-safe: the Client Components import this. The server-side loader lives in
// `sign-in-providers.ts`.
import type { AuthProviders } from "./identity";

/** The optional methods, as passed from the page (Server Component) into `SignIn`/`SignUp`. */
export interface SignInMethods {
  sso: boolean;
}

/** Used when the providers call fails: an emailed code works on every deployment. */
export const EMAIL_ONLY: SignInMethods = { sso: false };

/** Narrows the providers response to the optional methods, treating anything but `true` as off. */
export function toSignInMethods(p: Partial<AuthProviders> | null | undefined): SignInMethods {
  return { sso: p?.sso === true };
}

export type AltMethod = "email" | "sso";

/** The provider buttons in display order. `email` leads when the row carries the email code. */
export function altMethods(m: SignInMethods, opts: { email: boolean }): AltMethod[] {
  const out: AltMethod[] = opts.email ? ["email"] : [];
  if (m.sso) out.push("sso");
  return out;
}
