import type { Metadata } from "next";
import { headers } from "next/headers";
import { SignIn } from "@/components/onboarding/sign-in";
import { invitedHint } from "@/lib/invited-hint";
import { safeNext } from "@/lib/safe-next";

export const metadata: Metadata = { title: "Create your account" };

// The same identifier-first entry as /sign-in (docs/architecture/auth-flow.md), with its own heading.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { next } = await searchParams;
  const target = safeNext(next, "") || undefined;
  const invited = await invitedHint(target, await headers());
  return <SignIn mode="signup" next={target} invited={invited} />;
}
