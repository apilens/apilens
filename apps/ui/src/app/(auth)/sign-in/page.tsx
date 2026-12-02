import type { Metadata } from "next";
import { headers } from "next/headers";
import { SignIn } from "@/components/onboarding/sign-in";
import { invitedHint } from "@/lib/invited-hint";
import { safeNext } from "@/lib/safe-next";
import { signInNotice } from "@/lib/sign-in-notice";
import { signInMethods } from "@/lib/sign-in-providers";

export const metadata: Metadata = { title: "Sign in" };

type Query = { next?: string | string[]; error?: string | string[]; reason?: string | string[] };

export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const { next, error, reason } = await searchParams;
  const target = safeNext(next, "") || undefined;
  const [methods, invited] = await Promise.all([signInMethods(), invitedHint(target, await headers())]);
  return (
    <SignIn
      methods={methods}
      next={target}
      invited={invited}
      notice={signInNotice({ error, reason })}
    />
  );
}
