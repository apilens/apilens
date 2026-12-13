import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { InviteTeam } from "@/components/onboarding/invite-team";
import { getContext, getSession } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { ORG_SLUG } from "@/lib/org-slug";
import { orgHref } from "@/lib/routes";
import { safeNext } from "@/lib/safe-next";

export const metadata: Metadata = { title: "Invite your team" };

const PATH = "/onboarding/invite";

type Search = { org?: string | string[]; next?: string | string[] };

/**
 * "Invite your team" (Figma 78:742, task 36), right after "Name your organization" created one.
 * Owners and admins only: anyone else, or an organization the user isn't in, goes on to `next`
 * (the organization's home by default).
 */
export default async function Page({ searchParams }: { searchParams: Promise<Search> }) {
  const { org: slug, next } = await searchParams;
  const ctx = await getContext(PATH);
  const org = typeof slug === "string" && ORG_SLUG.test(slug) ? ctx.orgs.find((o) => o.slug === slug) : undefined;
  const target = safeNext(next, org ? orgHref(org.slug) : "/");
  if (!org || (org.role !== "owner" && org.role !== "admin")) redirect(target);
  // Who is already in: their addresses are flagged before anything is sent.
  const session = await getSession();
  const members = await session
    .call((o) => identity().listMembers(org.slug, o))
    .then((list) => (list ?? []).map((m) => m.user.email))
    .catch(() => [ctx.user.email]);
  return <InviteTeam org={{ slug: org.slug, name: org.name }} user={ctx.user} members={members} next={target} />;
}
