// Links into the entry pages that carry the address along (Figma G8, H routing table): "Sign in
// instead" from sign up, and "Change" or Back from Verify, open sign in with the email already in
// the field and the same `next`.
//
// Client-safe: no server imports.

import { isEntryEmail } from "./entry-email";
import { safeNext } from "./safe-next";

const MAX_EMAIL = 254;
/** Characters no address a person types here would carry; a link holding them is not trusted. */
const ODD = /[<>"'`(),;:\\[\]]/;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * The address a `?email=` asks sign in to start with, or undefined. Only a plausible address is
 * taken: it only fills the field the person can still edit, and is never shown anywhere else.
 */
export function prefillEmail(raw: string | string[] | undefined): string | undefined {
  const value = first(raw)?.trim();
  return value && value.length <= MAX_EMAIL && isEntryEmail(value) && !ODD.test(value) ? value : undefined;
}

/** `/sign-in` (or another entry page) with the address to fill in and where to land after. */
export function entryHref(path: "/sign-in" | "/sign-up", opts: { email?: string; next?: string } = {}): string {
  const q = new URLSearchParams();
  const email = opts.email ? prefillEmail(opts.email) : undefined;
  if (email) q.set("email", email);
  const next = safeNext(opts.next, "");
  if (next) q.set("next", next);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}
