// POST /api/auth/invitations/{token}/join {first_name?, last_name?}: a signed-out invitee joins.
// A new address whose link is fresh gets its account and session here, and `finishSignIn` accepts
// the invitation: `{ok: true, next}`. Otherwise identity emailed a code to the invited address:
// `{ok: true, code_sent: true, retry_after}`, and `…/verify` takes it.
import type { NextRequest } from "next/server";
import { callContext, finishSignIn, fromError, optionalString, readJson, success } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { invitePath } from "@/lib/invitations";

const MAX_NAME = 200;

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const body = await readJson(req);
    const names = { first_name: optionalString(body, "first_name", MAX_NAME), last_name: optionalString(body, "last_name", MAX_NAME) };
    const res = await identity().invitationJoin(token, { ...names, remember: true }, callContext(req));
    if (res.session) return await finishSignIn(res.session, true, invitePath(token));
    return success(invitePath(token), { code_sent: true, retry_after: res.retry_after });
  } catch (err) {
    return fromError(err);
  }
}
