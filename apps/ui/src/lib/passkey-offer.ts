// "Sign in faster next time" (Figma K10–K13): after an email-code sign-in, an account without a
// passkey on this device is offered one, once. Whether to offer is decided on this device alone
// (WebAuthn, the remembered sign-in method, when it was last offered), so it never asks identity
// whether an address has passkeys. The offer is remembered per account in `localStorage` as
// `{email: shownAt}`: shown, or skipped with "Not now", it stays away for 30 days.
//
// Client-safe: no server imports.

import type { RememberedAccount } from "./remembered-account";

export const PASSKEY_OFFER_KEY = "apilens.passkey-offer";
/** The page the offer lives on; `next` is where it continues to. */
export const PASSKEY_OFFER_PATH = "/passkey-offer";
/** How long an offer shown (or skipped) stays away. */
export const PASSKEY_OFFER_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function storage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // Blocked site data: never offered, never remembered.
  }
}

function readAll(store: StorageLike | null): Record<string, number> {
  try {
    const v: unknown = JSON.parse(store?.getItem(PASSKEY_OFFER_KEY) ?? "{}");
    if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, at]) => typeof at === "number" && Number.isFinite(at))) as Record<string, number>;
  } catch {
    return {};
  }
}

const keyOf = (email: string) => email.trim().toLowerCase();

/** When the offer was last shown to `email` on this device, or null. */
export function offerShownAt(email: string, store: StorageLike | null = storage()): number | null {
  return readAll(store)[keyOf(email)] ?? null;
}

/** Remembers that `email` was offered a passkey (shown, or skipped with "Not now") at `now`. */
export function markOfferShown(email: string, now = Date.now(), store: StorageLike | null = storage()): void {
  try {
    store?.setItem(PASSKEY_OFFER_KEY, JSON.stringify({ ...readAll(store), [keyOf(email)]: now }));
  } catch {
    // Storage full or blocked: the offer may come back, which is harmless.
  }
}

/**
 * Whether to offer a passkey after an email-code sign-in (K10): the browser can create one, this
 * device does not already sign the account in with a passkey (`remembered`, read before the code
 * sign-in overwrote it), and it was not offered in the last 30 days.
 */
export function shouldOfferPasskey({
  supported,
  remembered,
  shownAt,
  now = Date.now(),
}: {
  supported: boolean;
  remembered: Pick<RememberedAccount, "method"> | null | undefined;
  shownAt: number | null;
  now?: number;
}): boolean {
  if (!supported || remembered?.method === "passkey") return false;
  return shownAt === null || now - shownAt >= PASSKEY_OFFER_SNOOZE_MS;
}

/** The offer page, continuing to `next` afterwards. */
export function offerHref(next: string): string {
  return `${PASSKEY_OFFER_PATH}?${new URLSearchParams({ next })}`;
}

/** The offer's way on (K12, K13): to the one organization by name, else to APILens. */
export function continueLabel(orgs: readonly { name: string }[]): string {
  return orgs.length === 1 ? `Continue to ${orgs[0].name}` : "Continue to APILens";
}
