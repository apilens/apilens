// Routing decisions for the auth gate (`src/proxy.ts`), kept free of Next and crypto so they
// can be unit tested. The proxy decrypts the session cookie (decrypt-verify, never presence:
// a stale or tampered cookie must count as signed out, or `/` redirect-loops as it did in v1)
// and hands the result here.
import { safeNext } from "./safe-next";
import type { SessionPayload } from "./session-format";

/** Where signed-out users are sent; `next` carries the page they asked for. */
export const SIGN_IN_PATH = "/sign-in";
/** The one onboarding page, for a signed-in user without an organization (see `lib/landing.ts`). */
export const ONBOARDING_PATH = "/onboarding/welcome";
/** Where signed-out visitors to `/onboarding/*` are sent: sign up, then start onboarding. */
export const ONBOARDING_SIGN_UP_PATH = `/sign-up?${new URLSearchParams({ next: ONBOARDING_PATH })}`;

/**
 * Request header the gate sets when the access token is within {@link REFRESH_WINDOW_SECONDS}
 * of expiry (or past it). The server API client reads it to refresh before calling the backend.
 * The gate always strips any client-supplied value, so only the gate can set it.
 */
export const REFRESH_HEADER = "x-apilens-session-refresh";
/** Refresh when the access token expires within two minutes. */
export const REFRESH_WINDOW_SECONDS = 2 * 60;

/** Pages that never need a session. */
const PUBLIC_EXACT = new Set(["/sign-in", "/sign-up", "/sign-in-sso", "/verify"]);
/**
 * Path prefixes (whole segments) that never need a session. `/unsubscribe` and `/api/unsubscribe`
 * are the alert emails' unsubscribe page and their one-click (RFC 8058) endpoint.
 */
const PUBLIC_PREFIXES = ["/auth", "/invite", "/api/auth", "/unsubscribe", "/api/unsubscribe"];
/**
 * Steps of a sign-in in progress. A signed-in user has nothing left to do there, so a refresh or
 * Back after finishing one goes on to `next` (or `/`) instead of showing the step again: the
 * entry, the second factor and the lost-device request. `/verify` is one too, except a magic
 * link (`?token=`/`?link=`), whose page handles a link opened while signed in (keep or switch).
 * Recovery's status and cancel pages are not: their emailed links are for a signed-in owner too.
 */
const GUEST_ONLY = new Set(["/sign-in", "/sign-up", "/sign-in-sso", "/auth/2fa", "/auth/recovery"]);

function guestOnly(pathname: string, search: string): boolean {
  if (GUEST_ONLY.has(pathname)) return true;
  if (pathname !== "/verify") return false;
  const params = new URLSearchParams(search);
  return !params.has("token") && !params.has("link");
}

function isNavigation(method: string | undefined): boolean {
  return method === undefined || method === "GET" || method === "HEAD";
}

function underPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Whether `pathname` is reachable without a session. `/design*` is public in development only. */
export function isPublicPath(pathname: string, dev: boolean): boolean {
  if (PUBLIC_EXACT.has(pathname)) return true;
  if (PUBLIC_PREFIXES.some((p) => underPrefix(pathname, p))) return true;
  return dev && pathname.startsWith("/design");
}

/** Whether the access token is close enough to (or past) expiry to refresh. */
export function needsRefresh(session: Pick<SessionPayload, "exp">, nowSeconds: number): boolean {
  return session.exp - nowSeconds <= REFRESH_WINDOW_SECONDS;
}

export interface GateRequest {
  pathname: string;
  /** Raw query string including the leading `?`, or "". */
  search: string;
  /** The decrypted session cookie, or null when missing, tampered or malformed. */
  session: SessionPayload | null;
  nowSeconds: number;
  dev: boolean;
  /** The request's HTTP method; absent means a navigation (GET). */
  method?: string;
}

export type GateDecision =
  | { action: "next"; refresh: boolean }
  | { action: "redirect"; location: string }
  | { action: "unauthorized" };

/** Decides what the proxy does with a request. `location` is always a same-origin path. */
export function decide(req: GateRequest): GateDecision {
  const { pathname, search, session } = req;

  if (session) {
    // Only a navigation (a refresh or Back) bounces off a finished sign-in step. A Server Action
    // is a POST to the same page -- the code page saves the typed name with one, right after the
    // code signed the user in -- and redirecting it dropped the name unsaved.
    if (guestOnly(pathname, search) && isNavigation(req.method)) {
      const params = new URLSearchParams(search);
      return { action: "redirect", location: safeNext(params.get("next"), "/") };
    }
    // `/` itself (`app/page.tsx`) picks onboarding or the last project from the user's context.
    return { action: "next", refresh: needsRefresh(session, req.nowSeconds) };
  }

  // The code page needs the address the code went to; without one (and without a magic link)
  // start over at once, here rather than in the page, whose redirect would arrive after the
  // loading skeleton has streamed.
  if (pathname === "/verify") {
    const params = new URLSearchParams(search);
    if (!params.get("email")?.trim() && !params.has("token") && !params.has("link")) {
      const next = safeNext(params.get("next"), "");
      return { action: "redirect", location: next ? `${SIGN_IN_PATH}?${new URLSearchParams({ next })}` : SIGN_IN_PATH };
    }
  }
  if (isPublicPath(pathname, req.dev)) return { action: "next", refresh: false };
  // API callers get a 401 rather than an HTML sign-in page.
  if (underPrefix(pathname, "/api")) return { action: "unauthorized" };
  if (pathname === "/") return { action: "redirect", location: SIGN_IN_PATH };
  // Onboarding is for new accounts: sign up, then start at its first step (#326). A step that
  // carries its own `next` (the name step on the way to an invitation) keeps it through sign-up.
  if (underPrefix(pathname, "/onboarding")) {
    const kept = safeNext(new URLSearchParams(search).get("next"), "");
    return { action: "redirect", location: kept ? `/sign-up?${new URLSearchParams({ next: kept })}` : ONBOARDING_SIGN_UP_PATH };
  }
  const next = safeNext(pathname + search, "");
  return {
    action: "redirect",
    location: next ? `${SIGN_IN_PATH}?${new URLSearchParams({ next })}` : SIGN_IN_PATH,
  };
}
