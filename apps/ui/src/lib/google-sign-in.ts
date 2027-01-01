// "Continue with Google": a browser navigation to identity's start URL, which redirects to Google,
// through the UI's `/auth/start` hop that binds the sign-in to this browser.
// Client-safe; the start URL itself comes from the server (lib/google-start.ts).
import { viaSignInStart } from "./sign-in-start-href";

/** The start URL for one sign-in: always remembered, with the page to open afterwards. */
export function googleStartHref(start: string, next: string | undefined): string {
  const q = new URLSearchParams({ remember: "true" });
  if (next) q.set("next", next);
  return viaSignInStart(`${start}?${q}`);
}
