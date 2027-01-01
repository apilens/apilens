import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { RequiredTwoFactor } from "@/components/onboarding/required-two-factor";
import { getContext } from "@/lib/auth/server";
import { REQUIRED_SETUP_PATH, requiredSetupNext, requirementCopy } from "@/lib/two-factor-required";

export const metadata: Metadata = { title: "Set up two-factor" };

type Search = { next?: string | string[]; reason?: string | string[] };

// The full-screen setup an organization's two-factor requirement sends a restricted session to
// before the app (Figma 115:4481, 115:4303, 117:10919–11080). A session that is not restricted
// (set up meanwhile, or the requirement was lifted) goes straight on.
export default async function Page({ searchParams }: { searchParams: Promise<Search> }) {
  const { next: rawNext, reason } = await searchParams;
  const next = requiredSetupNext(rawNext);
  const ctx = await getContext(REQUIRED_SETUP_PATH);
  if (ctx.two_factor_setup_required !== true) redirect(next);
  const copy = requirementCopy(ctx.orgs, ctx.orgs.length, reason === "recovered");
  return <RequiredTwoFactor copy={copy} user={ctx.user} next={next} />;
}
