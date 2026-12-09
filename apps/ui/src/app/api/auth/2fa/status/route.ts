// GET /api/auth/2fa/status: whether the pending 2FA sign-in in this browser can still finish.
// The two-factor page calls it on load (T11), so a refresh or Back after the 5-minute window shows
// "this sign-in timed out" instead of a form that can only fail. Answers
// `{ok: true, next, status: "active", attempts_left, expires_in}` or `{ok: true, next, status: "expired"}`;
// an expired one also loses its cookie. Counts no attempt.
import type { NextRequest } from "next/server";
import { callContext, checkRequest, clearPreAuthCookie, fromError, readPreAuth, success } from "@/lib/auth-routes";
import { SIGN_IN_PATH } from "@/lib/auth-gate";
import { identity } from "@/lib/identity";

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
    return success(pre.next, {
      status: "active",
      attempts_left: pending.attempts_left,
      expires_in: pending.expires_in,
    });
  } catch (err) {
    return fromError(err);
  }
}
