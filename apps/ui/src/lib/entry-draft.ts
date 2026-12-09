// The address typed on sign in or sign up before Continue, kept for this tab only
// (`sessionStorage`), so browser Back from Verify returns to it, filled in and editable (G8,
// routing table 115:26539). It is only good while the code it asked for could still be used: an
// older one belongs to an earlier visit, and the page then starts as usual (the account chooser,
// or an empty field).
//
// Client-safe: no server imports.

/** `sessionStorage` key of the draft. */
export const ENTRY_DRAFT_KEY = "apilens.sign-in-email";

/** How long a draft is kept: the life of the emailed code. */
export const ENTRY_DRAFT_TTL_MS = 15 * 60 * 1000;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function tab(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The kept address, or "" when there is none, it is stale, or storage is blocked. */
export function readEntryDraft(store: StorageLike | null = tab(), now = Date.now()): string {
  try {
    const raw = store?.getItem(ENTRY_DRAFT_KEY);
    if (!raw) return "";
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return "";
    const { email, at } = v as Record<string, unknown>;
    if (typeof email !== "string" || typeof at !== "number" || now - at > ENTRY_DRAFT_TTL_MS || at > now) return "";
    return email;
  } catch {
    return ""; // An older build's bare string, junk, or blocked storage.
  }
}

/** Keeps `email` as typed before Continue. Silently does nothing if blocked. */
export function writeEntryDraft(email: string, store: StorageLike | null = tab(), now = Date.now()): void {
  try {
    store?.setItem(ENTRY_DRAFT_KEY, JSON.stringify({ email, at: now }));
  } catch {
    // Blocked storage: Back just shows an empty field.
  }
}
