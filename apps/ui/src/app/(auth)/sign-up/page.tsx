import type { Metadata } from "next";
import { headers } from "next/headers";
import { SignUp } from "@/components/onboarding/sign-up";
import { invitedHint } from "@/lib/invited-hint";
import { safeNext } from "@/lib/safe-next";
import { signInMethods } from "@/lib/sign-in-providers";

export const metadata: Metadata = { title: "Create your account" };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { next } = await searchParams;
  const target = safeNext(next, "") || undefined;
  const [methods, invited] = await Promise.all([signInMethods(), invitedHint(target, await headers())]);
  return <SignUp methods={methods} next={target} invited={invited} />;
}
