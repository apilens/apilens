import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { InviteTeam } from "@/components/onboarding/invite-team";
import { getContext } from "@/lib/auth/server";
import { ONBOARDING_INVITE_PATH } from "@/lib/onboarding-invite";
import { safeNext } from "@/lib/safe-next";

export const metadata: Metadata = { title: "Invite your team" };

type Query = { org?: string | string[]; next?: string | string[] };

/**
 * Onboarding's "Invite your team" step (#336), right after creating an organization. Only someone
 * who may invite there (owner or admin) sees it; anyone else, or an unknown organization, goes
 * straight on to `next`. Signed out, the auth gate sends `/onboarding/*` to sign-up.
 */
export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const { org, next } = await searchParams;
  const target = safeNext(next, "/");
  const ctx = await getContext(ONBOARDING_INVITE_PATH);
  const found = typeof org === "string" ? ctx.orgs.find((o) => o.slug === org) : undefined;
  if (!found || (found.role !== "owner" && found.role !== "admin")) redirect(target);
  return <InviteTeam org={{ slug: found.slug, name: found.name }} next={target} user={ctx.user} />;
}
