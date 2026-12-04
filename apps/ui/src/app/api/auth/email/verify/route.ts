// POST /api/auth/email/verify {email, code, remember?, next?}: signs in with the emailed code.
// Sets the session cookie and answers `{ok: true, next}`, or `{ok: false, code: "2fa_required"}`.
//
// When `next` is an invitation landing, the invitation is accepted here, so the landing is not
// shown a second time after the code (the visitor already chose it before signing in). This is a
// convenience of the UI only: identity's Accept still refuses unless the session's email is
// verified and equals the invited address (orgs.InvitationService.Accept), so nothing is admitted
// here that clicking Accept on the landing would not admit. A refusal is swallowed and the visitor
// lands on the invitation, which explains what went wrong.
import type { NextRequest } from "next/server";
import {
  callContext,
  email,
  finishSignIn,
  fromError,
  optionalBoolean,
  readJson,
  requestedNext,
  requiredString,
} from "@/lib/auth-routes";
import { contextFromHeaders, identity } from "@/lib/identity";
import { acceptInvitation, inviteTokenFromNext, invitedProjectName } from "@/lib/invitations";

export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const address = email(body);
    const code = requiredString(body, "code", 64);
    const remember = optionalBoolean(body, "remember");
    const result = await identity().emailVerify({ email: address, code, remember }, callContext(req));
    const next = requestedNext(body);

    // A 2FA challenge still owes a second factor, so there is no session to accept with yet; that
    // flow lands on the invitation and accepts from there.
    if ("access_token" in result) {
      const token = inviteTokenFromNext(next);
      if (token) {
        const accepted = await acceptedLanding(req, token, result.access_token);
        if (accepted) return await finishSignIn(result, remember, accepted);
      }
    }
    return await finishSignIn(result, remember, next);
  } catch (err) {
    return fromError(err);
  }
}

/** Where accepting `token` lands, or undefined when it was refused — then the landing explains. */
async function acceptedLanding(req: NextRequest, token: string, accessToken: string): Promise<string | undefined> {
  const o = { accessToken };
  try {
    const preview = await identity()
      .invitationLookup(token, contextFromHeaders(req.headers))
      .catch(() => null);
    return await acceptInvitation({
      projectName: invitedProjectName(preview),
      accept: () => identity().invitationAccept(token, o),
      context: () => identity().context(o),
      updateOnboarding: (patch) => identity().updateOnboarding(patch, o),
    });
  } catch {
    return undefined;
  }
}
