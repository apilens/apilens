// POST /api/auth/passkeys/login/verify {challenge_id, credential, remember?, next?, email?}: finishes
// a passkey sign-in with the browser's assertion. Sets the session cookie and answers
// `{ok: true, next, email}`: `email` is the account the passkey belongs to (the browser picked it,
// so the page did not know it), remembered on this device for the next sign-in.
//
// `email` is the address typed on the page. A passkey of another account signs no one in yet
// (K6): identity's `pending_token` waits in an httpOnly cookie and the answer is 409
// `{ok: false, code: "passkey_account_mismatch", email}` naming the passkey's account, until
// `POST /api/auth/passkeys/login/confirm` (the person chose it) spends it. An account whose
// organization enforces single sign-on gets 403 `{ok: false, code: "sso_required", start_url,
// email}` (K7): the passkey cannot stand in for the identity provider.
import { type NextRequest, NextResponse } from "next/server";
import {
  type AuthRouteBody,
  callContext,
  email,
  fromError,
  optionalBoolean,
  readJson,
  requestedNext,
  requiredObject,
  requiredString,
  setPasskeyConfirmCookie,
  signedIn,
} from "@/lib/auth-routes";
import { identity, isApiError } from "@/lib/identity";
import { safeNext } from "@/lib/safe-next";
import { ssoStartHref } from "@/lib/sso";

export async function POST(req: NextRequest) {
  let remember = false;
  let next: string | undefined;
  try {
    const body = await readJson(req);
    const challengeId = requiredString(body, "challenge_id", 256);
    const credential = requiredObject(body, "credential");
    remember = optionalBoolean(body, "remember");
    next = requestedNext(body);
    const typed = body.email === undefined || body.email === null ? undefined : email(body);
    const bundle = await identity().passkeyLoginVerify(
      { challenge_id: challengeId, response: credential, remember, ...(typed ? { email: typed } : {}) },
      callContext(req),
    );
    return await signedIn(bundle, remember, next, { email: bundle.user.email });
  } catch (err) {
    if (isApiError(err) && err.code === "passkey_account_mismatch" && err.problem?.pending_token && err.problem.email) {
      const body: AuthRouteBody & { email: string } = { ok: false, code: err.code, email: err.problem.email };
      const res = NextResponse.json(body, { status: err.status, headers: { "Cache-Control": "no-store" } });
      setPasskeyConfirmCookie(res, { token: err.problem.pending_token, remember, next: safeNext(next) });
      return res;
    }
    if (isApiError(err) && err.code === "sso_required") {
      const account = err.problem?.email;
      const startUrl = ssoStartHref(err.problem?.start_url, { email: account, next, remember });
      const body: AuthRouteBody & { email?: string } = {
        ok: false,
        code: err.code,
        ...(startUrl ? { start_url: startUrl } : {}),
        ...(account ? { email: account } : {}),
      };
      return NextResponse.json(body, { status: err.status, headers: { "Cache-Control": "no-store" } });
    }
    return fromError(err);
  }
}
