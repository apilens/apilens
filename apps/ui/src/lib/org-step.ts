// "Name your organization" (Figma O1–O21, task 35): the address made from the name, cleaning what
// is typed into the address, and the sentences the step shows. Pure, so it can be unit tested.

/** The longest organization address (the API's slug rule, `ORG_SLUG`). */
export const ORG_ADDRESS_MAX = 63;

/** Lower-case, apostrophes dropped ("Ada's" is `adas`), runs of anything else become one hyphen. */
function hyphenate(s: string): string {
  return s
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-");
}

/**
 * The address a name makes (O1–O3): like `slugify`, but up to 63 characters, and a long name is
 * cut at the last word break that fits rather than mid-word (O16).
 */
export function orgAddress(name: string): string {
  const s = hyphenate(name.trim()).replace(/^-+|-+$/g, "");
  if (s.length <= ORG_ADDRESS_MAX) return s;
  const cut = s.slice(0, ORG_ADDRESS_MAX + 1);
  const brk = cut.lastIndexOf("-");
  return (brk > 0 ? cut.slice(0, brk) : s.slice(0, ORG_ADDRESS_MAX)).replace(/-+$/, "");
}

/**
 * What typing into the address field leaves (O11): spaces, capitals and symbols become hyphens as
 * you type, leading and double hyphens are dropped, and one trailing hyphen is kept so the next
 * word can follow it. {@link finalAddress} drops that one too.
 */
export function typedAddress(raw: string): string {
  return hyphenate(raw).replace(/^-+/, "").slice(0, ORG_ADDRESS_MAX);
}

/** The address as it is checked and saved: no trailing hyphen. */
export function finalAddress(typed: string): string {
  return typed.replace(/-+$/, "");
}

/** O11: `You typed "Acme Labs!!", saved as acme-labs.` when cleaning changed what was typed. */
export function cleanedNote(raw: string, saved: string): string | null {
  if (!raw.trim() || !saved || raw === saved || raw === `${saved}-`) return null;
  return `You typed “${raw}”, saved as ${saved}.`;
}

/** The address field's helper while it is open (O10, O12). */
export function addressHelp(opts: { following: boolean; renamedSinceEdit: boolean }): string {
  if (!opts.following && opts.renamedSinceEdit) return "Not following the name since you edited it.";
  return "Lower-case letters, digits and hyphens. Shown in links; change it later in Organization settings.";
}

/** Under a taken address (O5, O7, O9, O13): what is wrong with it, in one sentence. */
export function takenMessage(opts: { address: string; host: string; name: string; reason?: "taken" | "reserved"; raced?: boolean; sameDomain?: boolean }): string {
  if (opts.raced) return "Someone just took that address. Pick another one.";
  if (opts.reason === "reserved") return `${opts.address} is reserved by APILens.`;
  if (opts.sameDomain) return "That address is taken.";
  const name = opts.name.trim();
  const url = opts.host ? `${opts.host}/org/${opts.address}` : opts.address;
  return `${url} belongs to another organization. ${name ? `Your name can stay ${name}; pick` : "Pick"} a free address.`;
}

/** The label over the suggestion badges: alternatives to joining colleagues (O7), or just free ones. */
export function suggestionsLabel(sameDomain: boolean): string {
  return sameDomain ? "Or create a separate organization at" : "Free addresses that still say who you are";
}

/** O7: who probably already uses the address, from the user's own email domain. */
export function sameDomainCallout(opts: { address: string; host: string; email: string }): { title: string; text: string } {
  const domain = opts.email.slice(opts.email.lastIndexOf("@") + 1);
  const url = opts.host ? `${opts.host}/org/${opts.address}` : opts.address;
  return {
    title: "Your company may already be here",
    text: `An organization at ${url} uses ${domain} addresses. Ask its admin to invite you instead of starting a separate one.`,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function daysText(n: number): string {
  return `${n} ${n === 1 ? "day" : "days"}`;
}

/** O8: "You deleted Acme 2 days ago. You can restore it with its projects for 5 more days." */
export function deletedNotice(deleted: { name: string; deleted_at: string; restore_before: string }, now = Date.now()): string {
  const ago = Math.max(0, Math.floor((now - Date.parse(deleted.deleted_at)) / DAY_MS));
  const left = Math.max(1, Math.ceil((Date.parse(deleted.restore_before) - now) / DAY_MS));
  const when = ago === 0 ? "today" : ago === 1 ? "yesterday" : `${daysText(ago)} ago`;
  return `You deleted ${deleted.name} ${when}. You can restore it with its projects for ${left} more ${left === 1 ? "day" : "days"}.`;
}

/** The longest organization name, and from where the step counts it down (O16). */
export const ORG_NAME_MAX = 100;
const NAME_COUNTER_FROM = 80;

/** What is wrong with the name, once it was touched (O15 too short, O18 only spaces). */
export function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return "Enter a name for your organization.";
  if ([...n].length < 2) return "Use at least 2 characters.";
  return null;
}

/** "93 / 100" from 80 characters on (O16); null below. */
export function nameCounter(name: string): string | null {
  const n = [...name].length;
  return n >= NAME_COUNTER_FROM ? `${n} / ${ORG_NAME_MAX}` : null;
}

/**
 * What is wrong with an address that cannot be checked: one character (O14), or a name with no
 * letters a link can use (東京チーム, O17), which asks for an address instead of an empty box.
 */
export function addressProblem(address: string, name: string): string | null {
  if (address.length === 1) return "Use at least 2 characters.";
  if (!address && name.trim().length > 1 && !orgAddress(name)) return "This name has no letters we can use in a link. Pick an address:";
  return null;
}

/** Mailbox providers whose domain says nothing about the user's company. */
const PUBLIC_MAIL = new Set(["gmail", "googlemail", "outlook", "hotmail", "live", "msn", "yahoo", "ymail", "icloud", "me", "mac", "aol", "proton", "protonmail", "pm", "gmx", "yandex", "zoho", "fastmail", "hey", "mail", "qq", "163", "126"]);

/**
 * O17: addresses made from the user's email and name when the organization name gives none: the
 * company of their email domain, then their first name with "team", then the email's local part
 * with "org".
 */
export function scriptSuggestions(email: string, fullName: string): string[] {
  const at = email.lastIndexOf("@");
  const local = orgAddress(at > 0 ? email.slice(0, at) : "");
  const label = at >= 0 ? (email.slice(at + 1).split(".")[0] ?? "").toLowerCase() : "";
  const company = PUBLIC_MAIL.has(label) ? "" : orgAddress(label);
  const first = orgAddress(fullName.trim().split(/\s+/)[0] ?? "");
  const out: string[] = [];
  for (const c of [company, first && `${first}-team`, local && `${local}-org`]) {
    if (c && c.length > 1 && !out.includes(c)) out.push(c);
  }
  return out.slice(0, 3);
}

/** O20: creating failed; nothing typed is lost and the same button retries. */
export function createFailure(name: string, code: string): string {
  const what = name.trim() || "your organization";
  switch (code) {
    case "network_error":
    case "timeout":
    case "unavailable":
      return `We couldn’t create ${what}. Check your connection and try again.`;
    case "rate_limited":
      return "Too many attempts in a row. Wait a moment and try again.";
    case "invalid_request":
    case "validation_failed":
    case "bad_request":
      return "That name or address isn’t allowed. Check them and try again.";
    default:
      return `We couldn’t create ${what}. Try again in a moment.`;
  }
}
