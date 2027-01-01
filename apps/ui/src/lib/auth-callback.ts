// The `/auth/callback` handoff, from the UI's side: organization SSO and Google sign-in use it.
//
// 1. Identity sends the browser to the organization's identity provider and, after its callback,
//    back to `/auth/callback?code=…` with a one-time handoff code (or to `/sign-in?error=<code>`).
// 2. The `/auth/callback` Route Handler runs {@link exchangeHandoff}: it redeems the code at
//    identity (`POST /auth/handoff`) on the server, seals the session cookie and redirects to the
//    sign-in's `next` (identity points a new user at onboarding), or parks the 2FA challenge in the
//    pre-auth cookie and goes to the two-factor step. Tokens never appear in a URL or a body.
//    The code is redeemed with this browser's sign-in nonce (lib/sign-in-start.ts), so a code
//    from a sign-in another browser started is refused (`browser_mismatch`, #1278 M5).
import "server-only";
import { type NextRequest, NextResponse } from "next/server";
import { SIGN_IN_PATH } from "./auth-gate";
import { clearPreAuthCookie, hintCookie, setPreAuthCookie, setSessionCookie } from "./auth-routes";
import { twoFactorPath } from "./email-verify";
import { acceptedLanding } from "./invite-accept";
import { env } from "./env";
import {
  type CallOptions,
  type IdentityClient,
  type SignInResult,
  contextFromHeaders,
  identity,
  isApiError,
  isTwoFactorRequired,
} from "./identity";
import { SECOND_FACTOR_PENDING } from "./last-signin";
import { safeNext } from "./safe-next";
import { SESSION_COOKIE_NAME, open } from "./session";
import { readBindingNonce } from "./sign-in-start";
import { redirectTo } from "@/lib/redirect";

/** The page identity redirects to with the handoff code. */
export const CALLBACK_PATH = "/auth/callback";


/** Longest handoff code accepted (matches `POST /api/auth/handoff`). */
const MAX_CODE_LENGTH = 2048;

/** `?error=` values passed through to the sign-in page; anything else becomes the generic one. */
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

/** Identity's code for a handoff that is unknown, expired or already used. */
const DEAD_CODE = "invalid_token";

/** What a failed redirect to `/sign-in` says when identity's code cannot be used (as identity's callback does). */
const FALLBACK_ERROR = "internal_error";

/** `/sign-in?error=<code>`, with an unusable code replaced by a generic one. */
export function signInErrorPath(code: string | null | undefined): string {
  const safe = code && ERROR_CODE.test(code) ? code : FALLBACK_ERROR;
  return `${SIGN_IN_PATH}?${new URLSearchParams({ error: safe })}`;
}

function redirect(req: NextRequest, location: string): NextResponse {
  const res = redirectTo(location, req.url);
  res.headers.set("Cache-Control", "no-store");
  // The handoff code rides in this request's URL: keep it out of Referer headers.
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}

export interface HandoffDeps {
  client?: IdentityClient;
}

/**
 * `GET /auth/callback?code=…` (or `?error=<code>`): redeems the handoff code identity issued after
 * an SSO or Google sign-in and redirects to `next` (joining the invitation it points at), the
 * two-factor step, or `/sign-in?error=…`.
 * A session already in the cookie is replaced, and revoked at identity (best effort).
 */
export async function exchangeHandoff(req: NextRequest, deps: HandoffDeps = {}): Promise<NextResponse> {
  const params = req.nextUrl.searchParams;
  const error = params.get("error");
  if (error !== null) return redirect(req, signInErrorPath(error));

  const code = params.get("code")?.trim();
  if (!code || code.length > MAX_CODE_LENGTH) return redirect(req, signInErrorPath(DEAD_CODE));

  const client = deps.client ?? identity();
  const context: CallOptions = contextFromHeaders(req.headers);
  let result: SignInResult;
  try {
    result = await client.handoff({ code, binding: readBindingNonce(req) ?? "" }, context);
  } catch (err) {
    if (!isApiError(err)) console.error("oauth handoff failed", err);
    return redirect(req, signInErrorPath(isApiError(err) && err.status !== 0 ? err.code : FALLBACK_ERROR));
  }

  if (isTwoFactorRequired(result)) {
    const target = safeNext(result.next);
    const res = redirect(req, twoFactorPath(target));
    hintCookie(res, SECOND_FACTOR_PENDING);
    setPreAuthCookie(res, { token: result.pre_auth_token, remember: result.remember ?? true, next: target });
    return res;
  }

  const previous = await open(req.cookies.get(SESSION_COOKIE_NAME)?.value);
  const accepted = await acceptedLanding(req.headers, result.next ?? undefined, result.access_token);
  const res = redirect(req, safeNext(accepted ?? result.next));
  try {
    await setSessionCookie(res, result, result.remember ?? true);
  } catch (err) {
    console.error("oauth handoff: malformed session bundle", err);
    return redirect(req, signInErrorPath(FALLBACK_ERROR));
  }
  clearPreAuthCookie(res);
  hintCookie(res, result.user.email);

  if (previous) {
    try {
      await client.logout({ refresh_token: previous.refresh }, { ...context, accessToken: previous.access });
    } catch (err) {
      console.warn("oauth handoff: previous session logout failed", err instanceof Error ? err.message : err);
    }
  }
  return res;
}
