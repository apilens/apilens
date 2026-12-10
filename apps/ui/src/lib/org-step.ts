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
