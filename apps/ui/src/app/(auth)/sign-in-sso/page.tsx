import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SignInSSO } from "@/components/onboarding/sign-in-sso";
import { alreadySignedInTarget } from "@/lib/already-signed-in";
import { getContext, getSession } from "@/lib/auth/server";
import { landingFor } from "@/lib/landing";
import { safeNext } from "@/lib/safe-next";

export const metadata: Metadata = { title: "Sign in with SSO" };

type Query = { next?: string | string[] };

// Company single sign-on on a page of its own, as Supabase's /sign-in-sso: a work email, then that
// organization's identity provider.
export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const { next } = await searchParams;
  const target = safeNext(next, "") || undefined;
  const session = await getSession();
  if (session.payload) {
    const ctx = await getContext("/sign-in-sso");
    redirect(alreadySignedInTarget(target, landingFor(ctx)));
  }
  return <SignInSSO next={target} />;
}
