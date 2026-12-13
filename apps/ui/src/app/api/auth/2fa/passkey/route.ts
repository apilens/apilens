// POST /api/auth/2fa/passkey {challenge_id, credential}: "Use a passkey" on the two-factor step
// (P1–P3). A passkey is a full sign-in on its own, so it finishes the sign-in the step was
// waiting on: identity deletes the pending pre-auth token, and this answer expires its cookie
// and sets the session with the first step's `remember` and `next`. Lives under the pre-auth
// cookie's path so it can read that cookie; options come from `/api/auth/passkeys/login/options`.
import type { NextRequest } from "next/server";
import { callContext, fromError, readJson, readPreAuth, requiredObject, requiredString, signedIn } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";

export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const challengeId = requiredString(body, "challenge_id", 256);
    const credential = requiredObject(body, "credential");
    // Without a pending sign-in (it expired meanwhile) the passkey still signs in, for a day.
    const pre = readPreAuth(req);
    const remember = pre?.remember ?? false;
    const bundle = await identity().passkeyLoginVerify(
      { challenge_id: challengeId, response: credential, remember, pre_auth_token: pre?.token },
      callContext(req),
    );
    return await signedIn(bundle, remember, pre?.next, { email: bundle.user.email });
  } catch (err) {
    return fromError(err);
  }
}
