// "Keep me signed in on this device for 30 days" on `/verify` (D2, Figma V12 115:2980). Checked,
// a sign-in gets identity's long session (30 days); unchecked, the short one (24 hours).
//
// The code is checked from the page, which sends the choice itself. The magic link opens in a
// fresh tab from the email, so the page also leaves the choice in a cookie that the link exchange
// reads ({@link rememberFromCookie}). Client-safe: no server imports.

/** The cookie that carries an unchecked box to the magic-link exchange. */
export const REMEMBER_COOKIE = "apilens_remember";

/** How long the cookie lives: as long as the code and link it is about (15 minutes), and a bit. */
const COOKIE_MAX_AGE = 30 * 60;

/** Help under an unchecked box. */
export const SHORT_SESSION_HINT = "You’ll be asked to sign in again after 24 hours.";

/** The choice the cookie carries: only an explicit "0" means a short session; anything else keeps the default. */
export function rememberFromCookie(value: string | undefined | null): boolean {
  return value !== "0";
}

/** The choice recorded in a `document.cookie` string, so a reload of `/verify` shows the box as it was left. */
export function rememberFromCookies(cookies: string): boolean {
  const pair = cookies.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${REMEMBER_COOKIE}=`));
  return rememberFromCookie(pair?.slice(REMEMBER_COOKIE.length + 1));
}

/** The `document.cookie` line that records `remember` (cleared when checked, the default). */
export function rememberCookie(remember: boolean, secure: boolean): string {
  const attrs = `; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
  return remember ? `${REMEMBER_COOKIE}=; Max-Age=0${attrs}` : `${REMEMBER_COOKIE}=0; Max-Age=${COOKIE_MAX_AGE}${attrs}`;
}
