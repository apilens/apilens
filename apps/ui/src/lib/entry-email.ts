// The work-email field on sign in and sign up (Figma A1–A3, G3): what it says under the field
// before anything is sent. Client-side only; identity checks the address again.
//
// Client-safe: no server imports.

import { suggestEmail } from "./email-typo";

/** The one line under an empty (A1) or malformed (A2) address. */
export const ENTRY_EMAIL_ERROR = "Enter a work email like you@company.com.";

/** A plausible address: something@domain.tld, no spaces. */
export function isEntryEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

/**
 * The error under the field, or null. `checked` is set once the field has been left with
 * something in it, or Continue was pressed: nobody is told off while still typing.
 */
export function entryEmailError(email: string, checked: boolean): string | null {
  return checked && !isEntryEmail(email) ? ENTRY_EMAIL_ERROR : null;
}

/**
 * "Did you mean …?" (A3) for a valid address whose domain looks like a slip, unless the user
 * already took or waved away that same suggestion. Shown alongside a usable address, never
 * instead of sending: an odd domain may be real.
 */
export function entryTypo(email: string, dismissed: string | null): string | null {
  if (!isEntryEmail(email)) return null;
  const typo = suggestEmail(email);
  if (typo === null || typo === dismissed) return null;
  return typo.trim().toLowerCase() === email.trim().toLowerCase() ? null : typo;
}
