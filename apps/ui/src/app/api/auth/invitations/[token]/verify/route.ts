// POST /api/auth/invitations/{token}/verify {code, remember?}: signs the invitee in with the code
// `…/join` emailed to the invited address, answering as /api/auth/email/verify does.
// `finishSignIn` accepts the invitation; a second factor accepts it once it is passed.
import type { NextRequest } from "next/server";
import { callContext, finishSignIn, fromError, optionalBoolean, readJson, requiredString } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { invitePath } from "@/lib/invitations";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const body = await readJson(req);
    const code = requiredString(body, "code", 64);
    const remember = optionalBoolean(body, "remember");
    return await finishSignIn(await identity().invitationVerify(token, { code, remember }, callContext(req)), remember, invitePath(token));
  } catch (err) {
    return fromError(err);
  }
}
