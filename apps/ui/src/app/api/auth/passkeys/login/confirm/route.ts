// POST /api/auth/passkeys/login/confirm {}: "Continue as …" after a passkey of another account
// than the typed one (K6). Spends the pending sign-in parked by `/api/auth/passkeys/login/verify`
// (its httpOnly cookie), sets the session with that sign-in's `remember` and `next`, and answers
// `{ok: true, next, email}` like verify. Without the cookie (expired, used) it answers 401
// `invalid_token` and the page starts over.
import type { NextRequest } from "next/server";
import {
  callContext,
  clearPasskeyConfirmCookie,
  failure,
  fromError,
  readJson,
  readPasskeyConfirm,
  signedIn,
} from "@/lib/auth-routes";
import { identity } from "@/lib/identity";

export async function POST(req: NextRequest) {
  try {
    await readJson(req);
    const pending = readPasskeyConfirm(req);
    if (!pending) return failure(401, "invalid_token");
    const bundle = await identity().passkeyLoginConfirm({ pending_token: pending.token }, callContext(req));
    const res = await signedIn(bundle, pending.remember, pending.next, { email: bundle.user.email });
    clearPasskeyConfirmCookie(res);
    return res;
  } catch (err) {
    const res = fromError(err);
    clearPasskeyConfirmCookie(res);
    return res;
  }
}
