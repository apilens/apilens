import type { Metadata } from "next";
import { SignIn } from "@/components/onboarding/sign-in";
import { safeNext } from "@/lib/safe-next";
import { signInNotice } from "@/lib/sign-in-notice";

export const metadata: Metadata = { title: "Sign in" };

type Query = { next?: string | string[]; error?: string | string[]; reason?: string | string[] };

export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const { next, error, reason } = await searchParams;
  const target = safeNext(next, "") || undefined;
  return <SignIn next={target} notice={signInNotice({ error, reason })} />;
}
