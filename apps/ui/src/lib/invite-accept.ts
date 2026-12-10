import "server-only";
// Accepting the invitation in a sign-in's `next` as part of signing in, so its landing isn't shown
// a second time. Identity's Accept still requires the session's verified email to be the invited
// address, so nothing is admitted here that clicking Accept on the landing would not admit.
import { contextFromHeaders, identity } from "./identity";
import { acceptInvitationOutcome, invitePath, inviteTokenFromNext, invitedProjectName } from "./invitations";
import type { InviteJoin } from "./verify-view";

/**
 * What signing in joins when `next` is an invitation (Figma V25), for `/verify` to say so up front;
 * undefined when there is none or it can't be looked up (the landing explains that later).
 */
export async function inviteJoin(headers: Headers, next: string | undefined): Promise<InviteJoin | undefined> {
  const token = inviteTokenFromNext(next);
  if (!token) return undefined;
  try {
    const preview = await identity().invitationLookup(token, contextFromHeaders(headers));
    return { orgName: preview.org.name, projectName: invitedProjectName(preview) };
  } catch {
    return undefined;
  }
}

/**
 * Where accepting the invitation in `next` lands, or undefined when there is none or it was refused.
 * When a project the invitation named was full, it lands back on the invitation to say so.
 */
export async function acceptedLanding(headers: Headers, next: string | undefined, accessToken: string): Promise<string | undefined> {
  const token = inviteTokenFromNext(next);
  if (!token) return undefined;
  const o = { accessToken };
  try {
    const preview = await identity()
      .invitationLookup(token, contextFromHeaders(headers))
      .catch(() => null);
    const { next: landing, accepted } = await acceptInvitationOutcome({
      projectName: invitedProjectName(preview),
      accept: () => identity().invitationAccept(token, o),
      context: () => identity().context(o),
      updateOnboarding: (patch) => identity().updateOnboarding(patch, o),
    });
    // A project was full, or the invitation was already used by this user (another tab, or a
    // second sign-in step after the first accepted it): back on the invitation, which says
    // "You're in" with what was granted. Already being a member changed nothing: that one lands.
    const used = !accepted.joined && !accepted.already_member;
    return accepted.skipped_projects?.length || used ? invitePath(token) : landing;
  } catch {
    return undefined;
  }
}
