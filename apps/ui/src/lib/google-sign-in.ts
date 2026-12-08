// "Continue with Google": a browser navigation to identity's start URL, which redirects to Google.
// Client-safe; the start URL itself comes from the server (lib/google-start.ts).

/** The start URL for one sign-in: always remembered, with the page to open afterwards. */
export function googleStartHref(start: string, next: string | undefined): string {
  const q = new URLSearchParams({ remember: "true" });
  if (next) q.set("next", next);
  return `${start}?${q}`;
}
