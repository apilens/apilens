// Every browser sign-in (Google, organization SSO, SSO re-authentication) starts through the UI's
// own `/auth/start` hop rather than linking straight to identity, so the sign-in is bound to this
// browser (login CSRF guard, #1278 M5; see lib/sign-in-start.ts). These build and read that hop's
// links. Client-safe: no server imports.

/** The UI Route Handler that binds a sign-in to this browser, then goes on to identity. */
export const SIGN_IN_START_PATH = "/auth/start";

/** `/auth/start?to=<identity start URL>`. Already-wrapped links are returned as they are. */
export function viaSignInStart(identityStartUrl: string): string {
  if (isSignInStart(identityStartUrl)) return identityStartUrl;
  return `${SIGN_IN_START_PATH}?${new URLSearchParams({ to: identityStartUrl })}`;
}

/** The identity start URL inside a `/auth/start` link, or `href` itself when it is not one. */
export function unwrapSignInStart(href: string): string {
  if (!isSignInStart(href)) return href;
  return new URLSearchParams(href.slice(SIGN_IN_START_PATH.length + 1)).get("to") ?? "";
}

function isSignInStart(href: string): boolean {
  return href.startsWith(`${SIGN_IN_START_PATH}?`);
}
