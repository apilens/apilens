import type { Metadata } from "next";
import { headers } from "next/headers";
import { UnsubscribePage, UnsubscribeProblem } from "@/components/onboarding/unsubscribe";
import { contextFromHeaders, identity, isApiError } from "@/lib/identity";
import { unsubscribeError } from "@/lib/unsubscribe";

// The token is a credential: keep it out of the Referer of anything the page links to.
export const metadata: Metadata = { title: "Stop alert emails", referrer: "no-referrer" };

/**
 * Linked from every alert and incident email ("Stop these emails"). Public. Opening it changes
 * nothing (mail scanners open links); unsubscribing is a button, and can be undone here.
 */
export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    const subscription = await identity().emailSubscription(token, contextFromHeaders(await headers()));
    return <UnsubscribePage token={token} initial={subscription} />;
  } catch (err) {
    if (!isApiError(err)) throw err;
    return <UnsubscribeProblem message={unsubscribeError(err.code)} />;
  }
}
