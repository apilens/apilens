// `GET /auth/start?to=<identity start URL>`: binds a browser sign-in to the browser that starts it
// (login CSRF guard, #1278 M5). Without it, an attacker could begin a Google or SSO sign-in as
// themselves, stop before redeeming the one-time handoff code, and send a victim
// `/auth/callback?code=…`: the victim would land signed in to the attacker's account.
//
// 1. This handler keeps a random nonce in an httpOnly, SameSite=Lax cookie on the UI origin (the
//    same one while it lives, so sign-ins in two tabs share it) and redirects to identity's start
//    URL with `binding=<base64url SHA-256 of the nonce>`; identity keeps it with the sign-in state.
// 2. `/auth/callback` redeems the handoff code with the nonce from the cookie (lib/auth-callback.ts)
//    and identity refuses it (`browser_mismatch`) unless it hashes to the start's binding.
// The raw nonce never appears in a URL.
import "server-only";
import { type NextRequest, NextResponse } from "next/server";
import { SIGN_IN_PATH } from "./auth-gate";
import { env } from "./env";
import { redirectTo } from "./redirect";
import { sessionCookieOptions } from "./session";

/** httpOnly cookie holding this browser's sign-in nonce. */
export const BINDING_COOKIE_NAME = "apilens_signin_binding";
/** `/auth/start`, `/auth/callback` and `POST /api/auth/handoff` read it, so it is site-wide. */
export const BINDING_COOKIE_PATH = "/";
/** Covers identity's 10-minute sign-in state with room for a slow identity provider. */
export const BINDING_MAX_AGE = 30 * 60;

/** Identity's browser sign-in starts: Google and an organization's SSO. */
const START_PATH = /^\/api\/v1\/auth\/(?:google|sso\/[^/]+)\/start$/;

/** 32 random bytes, base64url: the shape identity accepts. */
const NONCE = /^[A-Za-z0-9_-]{43}$/;

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** The binding identity is given for `nonce`: its SHA-256, base64url. */
export async function bindingOf(nonce: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce))));
}

/** This request's sign-in nonce, or null when the cookie is missing or malformed. */
export function readBindingNonce(req: NextRequest): string | null {
  const v = req.cookies.get(BINDING_COOKIE_NAME)?.value;
  return v && NONCE.test(v) ? v : null;
}

/**
 * `to` when it is one of identity's browser sign-in starts (on the public or internal identity
 * origin), else null: the hop must never become an open redirect.
 */
export function startTarget(to: string | null, origins: readonly string[]): URL | null {
  if (!to) return null;
  let url: URL;
  try {
    url = new URL(to);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || !origins.includes(url.origin) || !START_PATH.test(url.pathname)) return null;
  return url;
}

function identityOrigins(): string[] {
  const { publicApiUrl, apiUrl } = env();
  return [publicApiUrl, apiUrl].map((u) => new URL(u).origin);
}

/** `GET /auth/start?to=…`: sets (or keeps) the nonce cookie and goes on to identity with its binding. */
export async function startSignIn(req: NextRequest): Promise<NextResponse> {
  const target = startTarget(req.nextUrl.searchParams.get("to"), identityOrigins());
  if (!target) return noStore(redirectTo(`${SIGN_IN_PATH}?error=invalid_request`, req.url));

  const nonce = readBindingNonce(req) ?? base64url(crypto.getRandomValues(new Uint8Array(32)));
  target.searchParams.set("binding", await bindingOf(nonce));
  const res = noStore(NextResponse.redirect(target, 302));
  res.cookies.set(BINDING_COOKIE_NAME, nonce, {
    ...sessionCookieOptions(false),
    path: BINDING_COOKIE_PATH,
    maxAge: BINDING_MAX_AGE,
  });
  return res;
}

function noStore(res: NextResponse): NextResponse {
  res.headers.set("Cache-Control", "no-store");
  return res;
}
