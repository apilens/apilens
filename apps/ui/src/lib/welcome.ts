// The one onboarding screen (#326): the organization choices it offers. Pure, so the cross-checks can be unit tested; the Welcome page and its Server Actions
// apply them.
import type { MyInvitation, UserContext } from "./identity";
import { slugify } from "./org-slug";

/**
 * The organization name Welcome prefills: "Ada's org" from "Ada Lovelace", "" without a name and
 * "" for a first name `slugify` leaves nothing of (CJK, Cyrillic, Arabic, emoji) — its address
 * would come from the possessive alone (`s-org`), and an organization's address is immutable.
 */
export function suggestedOrgName(fullName: string): string {
  const [word = ""] = fullName.trim().split(/\s+/);
  if (!word || !slugify(word)) return "";
  const first = word[0].toUpperCase() + word.slice(1);
  return `${first}${first.toLowerCase().endsWith("s") ? "'" : "'s"} org`;
}

/** An organization Welcome offers, in the order the screen shows them. */
export type WelcomeCard =
  /** Already a member (an invitation accepted at its link, or a second sign-in): continue into it. */
  | { kind: "member"; slug: string; name: string; role?: UserContext["orgs"][number]["role"] }
  | { kind: "invitation"; id: string; slug: string; name: string; role: MyInvitation["role"]; invitedBy: string };

/**
 * One card per organization: the invitations waiting for the user's address first (someone asked
 * them to act), then the organizations they already belong to. An invitation is the only way into
 * an organization you are not already in — verified-domain join was removed.
 * `listMyInvitations` neither excludes organizations the user already belongs to nor merges two
 * invitations to the same one (addresses are trimmed, not lower-cased), so both are dropped here:
 * an organization never shows twice, and an invitation to one the user is already in is not shown.
 */
export function welcomeCards(ctx: UserContext, invitations: readonly MyInvitation[]): WelcomeCard[] {
  const seen = new Set(ctx.orgs.map((o) => o.slug));
  const invited: WelcomeCard[] = [];

  for (const inv of invitations) {
    if (seen.has(inv.org_slug)) continue;
    seen.add(inv.org_slug);
    invited.push({ kind: "invitation", id: inv.id, slug: inv.org_slug, name: inv.org_name, role: inv.role, invitedBy: inv.invited_by_name });
  }
  const members: WelcomeCard[] = ctx.orgs.map((o) => ({ kind: "member", slug: o.slug, name: o.name, role: o.role }));
  return [...invited, ...members];
}

/**
 * The notice Welcome shows once the invitation the user tried to join is gone (accepted, revoked
 * or expired elsewhere) and the list was reloaded: with nothing left to join it turns into naming
 * an organization (W1, info); with other cards left it stays on the list (W4, error). Null while
 * the invitation is still on offer, or when none was lost.
 */
export function lostInvitationNotice(
  lost: { slug: string; name: string } | null,
  cards: readonly WelcomeCard[],
): { tone: "info" | "error"; text: string } | null {
  if (!lost || cards.some((c) => c.kind === "invitation" && c.slug === lost.slug)) return null;
  return cards.length === 0
    ? { tone: "info", text: `Your invitation to ${lost.name} is no longer available. It may have been withdrawn.` }
    : { tone: "error", text: `You can’t join ${lost.name} anymore. Its invitation was withdrawn, so we refreshed the list.` };
}

/**
 * Welcome's heading and lead while it lists organizations: one invitation (Join Acme), several
 * (Join your team, W3), invitations next to organizations the user is already in (Choose where to
 * start, W2), or only those (Choose an organization).
 */
export function welcomeHeading(cards: readonly WelcomeCard[]): { title: string; lead: string } {
  const invites = cards.filter((c) => c.kind === "invitation").length;
  const members = cards.length - invites;
  const many = (n: number, one: string, other: string) => (n === 1 ? `an ${one}` : `${n} ${other}`);
  if (invites > 0 && members > 0) {
    return {
      title: "Choose where to start",
      lead: `You have ${many(invites, "invitation", "invitations")} and ${members === 1 ? "an organization" : `${members} organizations`} you already belong to.`,
    };
  }
  if (invites === 1) return { title: `Join ${cards[0].name}`, lead: "Join to see the same requests, traces and errors as your team." };
  if (invites > 1) {
    return {
      title: "Join your team",
      lead: `You’ve been invited to ${invites} organizations. Pick one to start with; you can join the ${invites === 2 ? "other" : "others"} later.`,
    };
  }
  return { title: "Choose an organization", lead: "Pick the organization to continue with, or start your own." };
}
