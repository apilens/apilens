import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Welcome } from "@/components/onboarding/welcome";
import { namePath } from "@/lib/onboarding-invite";
import { getMyInvitations, requireOnboardingStep } from "@/lib/auth/onboarding";
import { getContext } from "@/lib/auth/server";
import { env } from "@/lib/env";
import { savedAnswers } from "@/lib/onboarding-save";
import { welcomeCards } from "@/lib/welcome";

export const metadata: Metadata = { title: "Welcome" };

const PATH = "/onboarding/welcome";

// The only onboarding screen: the organization the signed-in user's projects live in.
export default async function Page() {
  await requireOnboardingStep("welcome");
  // Cached per request: the guard above already loaded it.
  const ctx = await getContext(PATH);
  // A name comes before the organization: an account that came in without one gives it first.
  if (!ctx.user.name?.trim()) redirect(namePath(PATH));
  const invitations = await getMyInvitations(PATH);
  return (
    <Welcome
      cards={welcomeCards(ctx, invitations)}
      user={ctx.user}
      name={ctx.user.name ?? ""}
      host={new URL(env().publicUrl).host}
      owned={ctx.orgs.filter((o) => o.role === "owner").map((o) => o.slug)}
      preferred={savedAnswers(ctx).org_slug ?? ""}
    />
  );
}
