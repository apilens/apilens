// Leaving the sign-in flow (signed in, second factor passed, organization joined or created,
// invitation accepted). Client-safe.

/**
 * Goes to `href` with a full page load that replaces the current history entry, never a client
 * navigation. A client navigation keeps the finished step (the code form, the Welcome screen) in
 * the router's cache, so Back or a soft refresh could show it again to someone already through;
 * a full load drops that cache, and the auth gate (`lib/auth-gate.ts`) answers any later visit.
 */
export function leaveFlow(href: string): void {
  window.location.replace(href);
}
