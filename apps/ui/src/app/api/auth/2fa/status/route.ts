// GET /api/auth/2fa/status: whether the pending 2FA sign-in in this browser can still finish.
// The two-factor page calls it on load (T11), so a refresh or Back after the 5-minute window shows
// "this sign-in timed out" instead of a form that can only fail. Answers
// `{ok: true, next, status: "active", attempts_left, expires_in, trust_allowed, recovery?}` or
// `{ok: true, next, status: "expired"}`; an expired one also loses its cookie. Counts no attempt.
//
// A browser trusted within the last 30 days (T12) skips the step here: with its cookie, and when
// policy allows trust, identity finishes the sign-in and this answers `{status: "signed_in"}` with
// the session cookie set. A trust identity no longer honours (cleared by recovery, turning 2FA off
// or signing out everywhere) loses its cookie and the form is shown.
import type { NextRequest } from "next/server";
import {
  callContext,
  checkRequest,
  clearPreAuthCookie,
  clearTrustedBrowserCookie,
  fromError,
  hintCookie,
  readPreAuth,
  readTrustedBrowser,
  signedIn,
  success,
} from "@/lib/auth-routes";
import { SIGN_IN_PATH } from "@/lib/auth-gate";
import { identity, isApiError } from "@/lib/identity";

export async function GET(req: NextRequest) {
  try {
    checkRequest(req);
    const pre = readPreAuth(req);
    if (!pre) return success(SIGN_IN_PATH, { status: "expired" });
    const pending = await identity().twoFactorPending({ pre_auth_token: pre.token }, callContext(req));
    if (pending.status !== "active") {
      const res = success(pre.next, { status: "expired" });
      clearPreAuthCookie(res);
      return res;
    }
    const browser = readTrustedBrowser(req);
    let untrusted = false;
    if (browser && pending.trust_allowed) {
      try {
        const bundle = await identity().twoFactorTrusted(
          { pre_auth_token: pre.token, trusted_browser_token: browser },
          callContext(req),
        );
        const res = await signedIn(bundle, pre.remember, pre.next, { status: "signed_in" });
        hintCookie(res, bundle.user.email);
        return res;
      } catch (err) {
        if (!isApiError(err) || err.code !== "invalid_code") throw err;
        untrusted = true;
      }
    }
    const res = success(pre.next, {
      status: "active",
      attempts_left: pending.attempts_left,
      expires_in: pending.expires_in,
      trust_allowed: pending.trust_allowed === true,
      ...(pending.recovery ? { recovery: pending.recovery } : {}),
    });
    if (untrusted) clearTrustedBrowserCookie(res);
    return res;
  } catch (err) {
    return fromError(err);
  }
}
