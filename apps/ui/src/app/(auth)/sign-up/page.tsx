import type { Metadata } from "next";
import { SignIn } from "@/components/onboarding/sign-in";
import { safeNext } from "@/lib/safe-next";

export const metadata: Metadata = { title: "Create your account" };

// The same identifier-first entry as /sign-in (docs/architecture/auth-flow.md), with its own heading.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { next } = await searchParams;
  const target = safeNext(next, "") || undefined;
  return <SignIn mode="signup" next={target} />;
}
