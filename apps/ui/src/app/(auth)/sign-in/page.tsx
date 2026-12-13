import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { SignIn } from "@/components/onboarding/sign-in";
import { alreadySignedInTarget } from "@/lib/already-signed-in";
import { getContext, getSession } from "@/lib/auth/server";
import { landingFor } from "@/lib/landing";
import { googleStart } from "@/lib/google-start";
import { invitedHint } from "@/lib/invited-hint";
import { prefillEmail } from "@/lib/entry-links";
import { safeNext } from "@/lib/safe-next";
import { signInNotice } from "@/lib/sign-in-notice";

export const metadata: Metadata = { title: "Sign in" };

type Query = { next?: string | string[]; error?: string | string[]; reason?: string | string[]; email?: string | string[] };

export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const { next, error, reason, email } = await searchParams;
  const target = safeNext(next, "") || undefined;
  // Already signed in? Don't show the form again — go on to where they were headed.
  const session = await getSession();
  if (session.payload) {
    const ctx = await getContext("/sign-in");
    redirect(alreadySignedInTarget(target, landingFor(ctx)));
  }
  const h = await headers();
  const [invited, google] = await Promise.all([invitedHint(target, h), googleStart(h)]);
  return <SignIn next={target} invited={invited} googleStart={google} notice={signInNotice({ error, reason })} email={prefillEmail(email)} />;
}
