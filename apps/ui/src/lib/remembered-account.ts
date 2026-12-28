// The accounts signed in on this device (#314, D5), shown as the chooser on the sign-in page. Up
// to three live in `localStorage` as a list of `{email, at, method?}`, newest first: written after
// a successful sign-in, each removable with "Remove from this device". `method` is how that
// account last signed in, and `onDevice` that its passkey is stored on this device (not a phone
// or a security key), so Continue goes straight to that passkey only when it is really here. An older build's single
// object reads as a list of one. Storage can be blocked (private windows, disabled site data) or
// hold junk, so every access is wrapped and anything unexpected reads as "nothing remembered":
// the page then shows the email field.
//
// Client-safe: no server imports.

/** `localStorage` key holding the remembered accounts. */
export const REMEMBERED_ACCOUNT_KEY = "apilens.remembered-account";

/** Most accounts one device remembers (D5). */
export const MAX_REMEMBERED_ACCOUNTS = 3;

/** How the remembered account last signed in on this device. */
export type RememberedMethod = "passkey" | "email";

export interface RememberedAccount {
  email: string;
  /** When it was last used to sign in, in ms since the epoch. */
  at: number;
  /** Absent for values written before methods were remembered: treated as unknown. */
  method?: RememberedMethod;
  /**
   * The passkey it last signed in with is stored on this device (WebAuthn's "platform"
   * attachment). Absent for one on a phone or a security key, and for entries written before
   * this was known: Continue then sends a code.
   */
  onDevice?: true;
}

const METHODS: readonly string[] = ["passkey", "email"] satisfies RememberedMethod[];

/** The subset of `Storage` used here, so tests can pass a fake. */
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // Accessing `localStorage` itself throws when site data is blocked.
  }
}

/** One stored entry, or null when it is not a usable account. */
function parseAccount(v: unknown): RememberedAccount | null {
  if (typeof v !== "object" || v === null) return null;
  const { email, at, method, onDevice } = v as Record<string, unknown>;
  if (typeof email !== "string" || !email.includes("@") || email.length > 320) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  // An unknown method (a newer build's, or junk) only loses the shortcut, not the account.
  if (typeof method !== "string" || !METHODS.includes(method)) return { email, at };
  return method === "passkey" && onDevice === true ? { email, at, method, onDevice: true } : { email, at, method: method as RememberedMethod };
}

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The remembered accounts, newest first and at most three; empty when there are none, storage is
 * blocked or the value is bad. A bad entry drops only itself.
 */
export function readRememberedAccounts(store: StorageLike | null = storage()): RememberedAccount[] {
  try {
    const raw = store?.getItem(REMEMBERED_ACCOUNT_KEY);
    if (!raw) return [];
    const v: unknown = JSON.parse(raw);
    const list = (Array.isArray(v) ? v : [v]).map(parseAccount).filter((a): a is RememberedAccount => a !== null);
    const unique = list.filter((a, i) => list.findIndex((b) => sameEmail(a.email, b.email)) === i);
    return unique.sort((a, b) => b.at - a.at).slice(0, MAX_REMEMBERED_ACCOUNTS);
  } catch {
    return [];
  }
}

/** The account last signed in on this device, or `null`. */
export function readRememberedAccount(store: StorageLike | null = storage()): RememberedAccount | null {
  return readRememberedAccounts(store)[0] ?? null;
}

function write(list: RememberedAccount[], store: StorageLike | null) {
  try {
    if (list.length === 0) store?.removeItem(REMEMBERED_ACCOUNT_KEY);
    else store?.setItem(REMEMBERED_ACCOUNT_KEY, JSON.stringify(list));
  } catch {
    // Blocked or full storage: the next sign-in just starts from the email field.
  }
}

/**
 * Remembers `email` as signed in now with `method`: it moves to the front, and the oldest falls
 * off past three. Silently does nothing if blocked.
 */
export function rememberAccount(
  email: string,
  method?: RememberedMethod,
  now = Date.now(),
  store: StorageLike | null = storage(),
): void {
  const value = email.trim();
  if (!value) return;
  writeAccount(method ? { email: value, at: now, method } : { email: value, at: now }, store);
}

/**
 * Remembers a passkey sign-in (or a passkey just saved): with `onDevice` the passkey is stored
 * on this device, so Continue opens it next time. One on a phone or a security key is remembered
 * as a sign-in only, and Continue emails a code: a passkey sheet with nothing on it to pick
 * would only be in the way.
 */
export function rememberPasskeySignIn(email: string, onDevice: boolean, now = Date.now(), store: StorageLike | null = storage()): void {
  const value = email.trim();
  if (!value) return;
  writeAccount(onDevice ? { email: value, at: now, method: "passkey", onDevice: true } : { email: value, at: now }, store);
}

function writeAccount(account: RememberedAccount, store: StorageLike | null) {
  const value = account.email;
  const others = readRememberedAccounts(store).filter((a) => !sameEmail(a.email, value));
  write([account, ...others].sort((a, b) => b.at - a.at).slice(0, MAX_REMEMBERED_ACCOUNTS), store);
}

/**
 * Forgets `email` on this device ("Remove from this device"; the account itself is untouched),
 * or every remembered account without one.
 */
export function forgetAccount(email?: string, store: StorageLike | null = storage()): void {
  if (email === undefined) return write([], store);
  write(
    readRememberedAccounts(store).filter((a) => !sameEmail(a.email, email)),
    store,
  );
}

/**
 * Whether the chooser offers "Remove an account from this device" (E1): with several accounts.
 * A single one (76:134) is replaced by signing in with another.
 */
export function canRemoveAccounts(list: readonly RememberedAccount[]): boolean {
  return list.length > 1;
}

/** After an email change: the remembered entry for `from` now reads `to`, keeping its place. */
export function renameRememberedAccount(from: string, to: string, store: StorageLike | null = storage()): void {
  const list = readRememberedAccounts(store);
  if (!list.some((a) => sameEmail(a.email, from))) return;
  write(
    list.filter((a) => !sameEmail(a.email, to)).map((a) => (sameEmail(a.email, from) ? { ...a, email: to.trim() } : a)),
    store,
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Day-granular relative time for "Used on this device …": "today", "yesterday", "3 days ago",
 * "2 weeks ago", "5 months ago", "2 years ago". Calendar days in local time, so a sign-in at
 * 23:50 reads "yesterday" ten minutes later. A time in the future reads "today".
 */
export function relativeDay(at: number, now = Date.now()): string {
  const startOf = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((startOf(now) - startOf(at)) / DAY_MS);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"} ago`;
  if (days < 14) return unit(days, "day");
  if (days < 60) return unit(Math.floor(days / 7), "week");
  if (days < 365) return unit(Math.floor(days / 30), "month");
  return unit(Math.floor(days / 365), "year");
}

/** Two-letter avatar initials from an email's local part: "amit.m@x.co" → "AM", "neel@x.co" → "NE". */
export function emailInitials(email: string): string {
  // A masked address ("n***@x.co") has only its first letter to show.
  const local = (email.split("@")[0] ?? "").replaceAll("*", "");
  const parts = local.split(/[._+-]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : local.slice(0, 2);
  return (letters || "?").toUpperCase();
}

/** Whether `email` could be the masked address an invitation shows ("w***@example.com"). */
export function fitsMaskedEmail(email: string, masked: string): boolean {
  const [local = "", domain = ""] = email.toLowerCase().split("@");
  const [mLocal = "", mDomain = ""] = masked.toLowerCase().split("@");
  return local[0] === mLocal[0] && domain === mDomain;
}
