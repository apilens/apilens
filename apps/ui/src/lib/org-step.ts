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
