// Onboarding's "Invite your team" step (Figma 78:742, 108:1666, 98:1183; task 36): a chip per
// person with their own role, a compact view of the first few with "+N more", the full list on
// demand, "Set all to", and the people who can't be invited flagged before anything is sent.
// Pure; safe in Client Components and Server Actions alike.
import type { InviteResult, InviteRole } from "./identity";
import { type InviteChip, MAX_INVITES } from "./invite-input";
import { roleLabel } from "./scope";

/** How many chips the compact field shows before "+N more" (78:742). */
export const COMPACT_CHIPS = 4;

/** Where a chip stands: can be sent, isn't an address (red), or is already in the org (amber). */
export type ChipState = "ready" | "invalid" | "member";

/** The state of `chip`, given the addresses already in the organization (lower-case). */
export function chipState(chip: InviteChip, members: ReadonlySet<string>): ChipState {
  if (!chip.valid) return "invalid";
  if (chip.problem || members.has(chip.email.toLowerCase())) return "member";
  return "ready";
}

/** Why a chip can't be sent, as its row says it (98:1183); null when it can. */
export function chipReason(chip: InviteChip, members: ReadonlySet<string>, orgName: string): string | null {
  switch (chipState(chip, members)) {
    case "invalid":
      return "Not a valid email";
    case "member":
      return chip.problem ?? `Already in ${orgName}`;
    default:
      return null;
  }
}

/** The chips that can be sent. */
export function readyChips(chips: readonly InviteChip[], members: ReadonlySet<string>): InviteChip[] {
  return chips.filter((c) => chipState(c, members) === "ready");
}

/** Every chip set to `role` ("Set all to"). */
export function setAllRoles(chips: readonly InviteChip[], role: InviteRole): InviteChip[] {
  return chips.map((c) => ({ ...c, role }));
}

/** The role every chip has, or null when they differ (or there are none). */
export function commonRole(chips: readonly InviteChip[]): InviteRole | null {
  const first = chips[0]?.role;
  return first && chips.every((c) => c.role === first) ? first : null;
}

/**
 * The line under the field: "12 people · 10 Members, 2 Admins" when everyone can be sent (78:742),
 * "12 people · 10 ready" plus how many need attention otherwise (108:1666).
 */
export function teamSummary(chips: readonly InviteChip[], members: ReadonlySet<string>): { people: string; detail: string; attention: number } {
  const ready = readyChips(chips, members);
  const attention = chips.length - ready.length;
  const people = `${chips.length} ${chips.length === 1 ? "person" : "people"}`;
  if (attention > 0) return { people, detail: `${ready.length} ready`, attention };
  const counts = new Map<InviteRole, number>();
  for (const c of ready) counts.set(c.role, (counts.get(c.role) ?? 0) + 1);
  const detail = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([role, n]) => `${n} ${roleLabel(role)}${n === 1 ? "" : "s"}`)
    .join(", ");
  return { people, detail, attention: 0 };
}

/** "2 need attention" / "1 needs attention". */
export function attentionLabel(n: number): string {
  return `${n} ${n === 1 ? "needs" : "need"} attention`;
}

/** The send button: how many go, never the flagged ones. */
export function sendLabel(ready: number): string {
  return ready === 1 ? "Send 1 invitation" : `Send ${ready} invitations`;
}

/** What blocks sending, or null: nobody ready, or more than one request takes. */
export function sendProblem(chips: readonly InviteChip[], members: ReadonlySet<string>): string | null {
  const ready = readyChips(chips, members).length;
  if (ready === 0) return chips.length ? "Nobody here can be invited yet. Fix or remove the flagged addresses." : "Enter at least one email address.";
  if (ready > MAX_INVITES) return `Invite at most ${MAX_INVITES} people at a time.`;
  return null;
}

/**
 * The chips left after sending: the ones the server refused, flagged with why, so they can be
 * fixed or removed (`invalid_email` red, `already_member` amber). Sent ones and duplicates go.
 */
export function refusedChips(chips: readonly InviteChip[], results: readonly InviteResult[], orgName: string): InviteChip[] {
  const out: InviteChip[] = [];
  for (const r of results) {
    const chip = chips.find((c) => c.email.toLowerCase() === r.email.toLowerCase());
    if (!chip) continue;
    if (r.status === "invalid_email") out.push({ ...chip, valid: false });
    else if (r.status === "already_member") out.push({ ...chip, problem: `Already in ${orgName}` });
  }
  return out;
}
