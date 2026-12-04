// Where a visitor who is ALREADY signed in goes when they open /sign-in or /sign-up.
//
// Without this they get the form again and can start a second sign-in on top of their session,
// which is the one plainly wrong state in the auth flow. They are sent on instead: to whatever
// `next` asked for — an invitation link still works this way — else to their own landing page.
//
// Switching accounts is still possible, because every path that means it signs out first (the
// invitation's "Sign in with …" does, and so does the account menu). Pure, so the rule is tested
// without a session.

/** Auth pages, which a signed-in visitor must never be bounced back to: that would loop. */
const AUTH_PATHS = ["/sign-in", "/sign-up", "/verify", "/auth", "/onboarding"];

/** `next` if it is somewhere worth going, else `landing`. */
export function alreadySignedInTarget(next: string | undefined | null, landing: string): string {
  if (!next) return landing;
  const path = next.split(/[?#]/)[0];
  const isAuth = AUTH_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
  return isAuth ? landing : next;
}
