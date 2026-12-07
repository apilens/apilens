// The name typed on the create-account form (#326), kept in this browser until the account exists.
// The account is created when its code is verified, so the name can only be saved then, by the
// code page. It is cleared once that save confirms, never before: whatever reaches the name step
// instead -- a failed save, or an emailed link redeemed on the server, which cannot read this
// storage -- prefills the form from what is still kept. Storage can be blocked; the name can then
// be set in account settings. Client-safe.

const KEY = "apilens.pending-name";

/** First and last name as one `name`, the way the account stores it. */
export function fullName(first: string, last: string): string {
  return `${first.trim()} ${last.trim()}`.trim();
}

/** Keeps `name` for the sign-up of `email` until its code is verified. */
export function rememberPendingName(email: string, name: string): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ email: email.trim().toLowerCase(), name }));
  } catch {
    // Blocked storage: the name can be set in account settings.
  }
}

/** The name kept for `email` (left in place), split back into first and last for a form. */
export function peekPendingName(email: string): { first: string; last: string } | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as { email?: unknown; name?: unknown };
    if (saved.email !== email.trim().toLowerCase() || typeof saved.name !== "string" || !saved.name.trim()) return null;
    const [first = "", ...rest] = saved.name.trim().split(/\s+/);
    return { first, last: rest.join(" ") };
  } catch {
    return null;
  }
}

/** Forgets the kept name (it has been saved). */
export function clearPendingName(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Blocked storage: nothing was kept.
  }
}
