import "server-only";
// Accepting the invitation in a sign-in's `next` as part of signing in, so its landing isn't shown
// a second time. Identity's Accept still requires the session's verified email to be the invited
// address, so nothing is admitted here that clicking Accept on the landing would not admit.
import { contextFromHeaders, identity } from "./identity";
import { acceptInvitation, inviteTokenFromNext, invitedProjectName } from "./invitations";

/** Where accepting the invitation in `next` lands, or undefined when there is none or it was refused. */
export async function acceptedLanding(headers: Headers, next: string | undefined, accessToken: string): Promise<string | undefined> {
  const token = inviteTokenFromNext(next);
  if (!token) return undefined;
  const o = { accessToken };
  try {
    const preview = await identity()
      .invitationLookup(token, contextFromHeaders(headers))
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
