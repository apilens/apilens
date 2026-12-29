import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { namePath } from "@/lib/onboarding-invite";
import { InviteLanding, InviteRateLimited, InviteRetry, InviteState } from "@/components/onboarding/invite";
import { getContext, getSession } from "@/lib/auth/server";
import { googleStart } from "@/lib/google-start";
import { googleStartHref } from "@/lib/google-sign-in";
import { ssoStartHref } from "@/lib/sso";
import { isSessionExpired } from "@/lib/server-session";
import { type InvitationPreview, contextFromHeaders, identity, isApiError } from "@/lib/identity";
import { expiresIn, inviteBrokenView, inviteGoneView, invitePath, inviteProblem, isGone } from "@/lib/invitations";
import { ROLE_LABELS } from "@/lib/project-access";
import { roleLabel } from "@/lib/scope";

// The token is a credential: keep it out of the Referer of anything the page links to.
export const metadata: Metadata = { title: "Join your team", referrer: "no-referrer" };

type Params = { token: string };

/**
 * The invitation landing (#337). Public: the invitation is looked up on the server (identity's
 * rate-limited `GET /auth/invitations/{token}`) and shown before any sign-in. Signed-in visitors
 * accept it here; signed-out ones sign in from here too, as `sign_in` says they can. An invitation sent from a
 * project's Access page names that project and the role it gives there (#809).
 */
export default async function Page({ params }: { params: Promise<Params> }) {
  const { token } = await params;
  const session = await getSession();
  const ctx = contextFromHeaders(await headers());

  // With a session the lookup also says whether the invitation is for this user (I5, I6).
  let preview: InvitationPreview;
  try {
    preview = session.payload
      ? await session.call((o) => identity().invitationLookup(token, { ...ctx, ...o })).catch((err) => {
          if (isSessionExpired(err)) return identity().invitationLookup(token, ctx);
          throw err;
        })
      : await identity().invitationLookup(token, ctx);
  } catch (err) {
    if (!isApiError(err)) throw err;
    const problem = inviteProblem(err.code);
    const signedIn = Boolean(session.payload);
    // Back, a refresh or another tab after joining: the used link recognises you (I8).
    const user = signedIn ? (await getContext(invitePath(token))).user : undefined;
    // Expired, withdrawn, replaced, deleted or used (I8–I12): say exactly what happened.
    if (isGone(problem)) {
      return <InviteState user={user} view={inviteGoneView(problem, err.problem?.invitation ?? null, { token, signedIn })} />;
    }
    if (problem === "rate_limited") return <InviteRateLimited retryAfter={err.retryAfter ?? 60} />;
    if (problem === "invite_malformed" || problem === "invalid_token") return <InviteState view={inviteBrokenView(problem)} />;
    return <InviteRetry view={inviteBrokenView("error")} />;
  }

  const me = session.payload ? (await getContext(invitePath(token))).user : undefined;
  // Signed in without a name (a new address that came in through sign-in): the name comes first.
  if (me && !me.name?.trim()) redirect(namePath(invitePath(token)));
  const google = me ? undefined : await googleStart(await headers());
  return (
    <InviteLanding
      signIn={preview.sign_in}
      ssoHref={ssoStartHref(preview.sso_start_url, { next: invitePath(token) }) ?? undefined}
      googleHref={google && googleStartHref(google, invitePath(token))}
      token={token}
      me={me ? { name: me.name, email: me.email } : undefined}
      viewer={me ? preview.viewer : undefined}
      invite={{
        orgName: preview.org.name,
        orgSlug: preview.org.slug,
        inviterName: preview.inviter_name ?? "",
        emailMasked: preview.email_masked,
        roleLabel: roleLabel(preview.role),
        expiresIn: expiresIn(preview.expires_at),
        projects: (preview.projects ?? []).map((p) => ({ name: p.name, roleLabel: ROLE_LABELS[p.role] ?? p.role })),
      }}
    />
  );
}
