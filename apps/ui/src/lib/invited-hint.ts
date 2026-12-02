// Who an invitation is for, shown on the sign-in and sign-up screens reached from one.
//
// The address is resolved here, on the server, from the token in `next` — never from a query
// parameter the browser could set, which would let a crafted link put any address in front of
// someone as if APILens had named it. The masked form is all that is shown; it is the same string
// the public invitation landing already shows, so this reveals nothing new.
import { type InvitationPreview, contextFromHeaders, identity } from "./identity";
import { inviteTokenFromNext } from "./invitations";

export interface InvitedHint {
  orgName: string;
  emailMasked: string;
}

/** The organization and masked address of the invitation `next` points at, or undefined. */
export async function invitedHint(next: string | undefined, headers: Headers): Promise<InvitedHint | undefined> {
  const token = inviteTokenFromNext(next);
  if (!token) return undefined;
  let preview: InvitationPreview;
  try {
    preview = await identity().invitationLookup(token, contextFromHeaders(headers));
  } catch {
    // Expired, revoked, unknown, or identity is down: the landing says so; this is only a hint.
    return undefined;
  }
  if (!preview.email_masked) return undefined;
  return { orgName: preview.org.name, emailMasked: preview.email_masked };
}
