import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { NameStep } from "@/components/onboarding/name-step";
import { getContext } from "@/lib/auth/server";
import { ONBOARDING_NAME_PATH } from "@/lib/onboarding-invite";
import { safeNext } from "@/lib/safe-next";

export const metadata: Metadata = { title: "Your name" };

/**
 * "What's your name?": every account gets a name before anything else, whichever way it came in
 * (sign-in with a new address, an emailed link, an invitation). The code page, Welcome and the
 * invitation page send an account without one here; one that has a name goes straight on.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  const target = safeNext(next, "/");
  const ctx = await getContext(ONBOARDING_NAME_PATH);
  if (ctx.user.name?.trim()) redirect(target);
  return <NameStep next={target} user={ctx.user} />;
}
