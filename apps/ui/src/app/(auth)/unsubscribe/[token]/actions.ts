"use server";

// Server Action of the alert email unsubscribe page: stops (or restarts) the alert and incident
// emails of one notification channel to one address, named by the emailed token. Public, like the
// page; identity rate-limits it per client IP. Failures answer a sentence to show, never a raw error.
import { headers } from "next/headers";
import { type EmailSubscription, contextFromHeaders, identity, isApiError } from "@/lib/identity";
import { unsubscribeError } from "@/lib/unsubscribe";

export type SetSubscriptionResult = { ok: true; subscription: EmailSubscription } | { ok: false; error: string; code?: string };

/** Unsubscribes the token's address (`unsubscribed` true) or subscribes it again. */
export async function setSubscription(token: string, unsubscribed: boolean): Promise<SetSubscriptionResult> {
  if (typeof token !== "string" || token === "" || token.length > 64 || typeof unsubscribed !== "boolean") {
    return { ok: false, error: unsubscribeError("invalid_token"), code: "invalid_token" };
  }
  const ctx = contextFromHeaders(await headers());
  try {
    const subscription = unsubscribed ? await identity().unsubscribeEmail(token, ctx) : await identity().resubscribeEmail(token, ctx);
    return { ok: true, subscription };
  } catch (err) {
    if (!isApiError(err)) throw err;
    return { ok: false, error: unsubscribeError(err.code), code: err.code };
  }
}
