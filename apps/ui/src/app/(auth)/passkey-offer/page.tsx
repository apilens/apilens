import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PasskeyOffer } from "@/components/onboarding/passkey-offer";
import { getContext } from "@/lib/auth/server";
import { PASSKEY_OFFER_PATH, continueLabel } from "@/lib/passkey-offer";
import { safeNext } from "@/lib/safe-next";
import { requiredSetupRedirect } from "@/lib/two-factor-required";

export const metadata: Metadata = { title: "Add a passkey" };

/**
 * "Sign in faster next time" (Figma K10–K13): the code page sends an email-code sign-in here once
 * (lib/passkey-offer.ts decides, on the device), and it continues to `next` either way. A session
 * an organization restricts to setting up two-factor goes to that setup instead.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  const raw = typeof next === "string" ? next : "";
  const target = raw.split("?")[0] === PASSKEY_OFFER_PATH ? "/" : safeNext(raw, "/");
  const ctx = await getContext(PASSKEY_OFFER_PATH);
  const required = requiredSetupRedirect(ctx, target);
  if (required) redirect(required);
  return <PasskeyOffer user={ctx.user} next={target} continueLabel={continueLabel(ctx.orgs)} />;
}
