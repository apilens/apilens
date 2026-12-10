import { describe, expect, it } from "vitest";
import type { ContextOrg, MyInvitation, UserContext } from "./identity";
import { type WelcomeCard, lostInvitationNotice, suggestedOrgName, welcomeCards, welcomeHeading } from "./welcome";

const org = (slug: string, name: string): ContextOrg => ({ id: `org_${slug}`, slug, name, role: "member", projects: [] });

function ctx(orgs: ContextOrg[] = []): UserContext {
  return {
    user: {
      id: "u1",
      email: "ada@example.com",
      email_verified: true,
      name: "Ada Lovelace",
      avatar_url: null,
      preferences: {},
      onboarding: { step: "welcome", completed: false },
      created_at: "2026-11-01T00:00:00Z",
    },
    orgs,
    last_project_slug: null,
    onboarding: { step: "welcome", completed: false },
    capabilities: {},
  };
}

const invitation = (over: Partial<MyInvitation> = {}): MyInvitation => ({
  id: "inv1",
  org_slug: "globex",
  org_name: "Globex",
  role: "member",
  invited_by_name: "Olive Owner",
  expires_at: "2026-12-01T00:00:00Z",
  ...over,
});

describe("suggestedOrgName", () => {
  it("suggests an organization name from the first name", () => {
    expect(suggestedOrgName("Ada Lovelace")).toBe("Ada's org");
    expect(suggestedOrgName("  ada  ")).toBe("Ada's org");
    expect(suggestedOrgName("")).toBe("");
    expect(suggestedOrgName("Alexis")).toBe("Alexis' org");
  });

  it("suggests nothing when the first name gives no address", () => {
    // "张伟's org" would become the address `s-org`, from the possessive alone, and an
    // organization's address cannot be changed afterwards.
    expect(suggestedOrgName("张伟")).toBe("");
    expect(suggestedOrgName("张伟 Zhang")).toBe("");
    expect(suggestedOrgName("🙂")).toBe("");
    expect(suggestedOrgName("Зоя")).toBe("");
  });
});

describe("welcomeCards", () => {
  it("offers invitations first, then the organizations already joined", () => {
    const cards = welcomeCards(ctx([org("acme", "Acme")]), [invitation()]);
    expect(cards.map((c) => `${c.kind}:${c.slug}`)).toEqual(["invitation:globex", "member:acme"]);
  });

  it("offers an invitation with its role and inviter", () => {
    expect(welcomeCards(ctx(), [invitation()])).toEqual([
      { kind: "invitation", id: "inv1", slug: "globex", name: "Globex", role: "member", invitedBy: "Olive Owner" },
    ]);
  });

  it("never offers an invitation to an organization the user already belongs to", () => {
    const cards = welcomeCards(ctx([org("globex", "Globex")]), [invitation()]);
    expect(cards).toEqual([{ kind: "member", slug: "globex", name: "Globex", role: "member" }]);
  });

  it("shows one card per organization when two invitations share it", () => {
    // Invitation addresses are trimmed but not lower-cased, so one organization can hold a
    // pending invitation for Bob@x.com and another for bob@x.com.
    const cards = welcomeCards(ctx(), [invitation(), invitation({ id: "inv2", role: "admin" })]);
    expect(cards).toEqual([
      { kind: "invitation", id: "inv1", slug: "globex", name: "Globex", role: "member", invitedBy: "Olive Owner" },
    ]);
  });

  it("offers nothing to a new account with no invitation — domain join is gone", () => {
    expect(welcomeCards(ctx(), [])).toEqual([]);
  });
});

describe("lostInvitationNotice", () => {
  const lost = { slug: "acme", name: "Acme" };
  it("says nothing while the invitation is still on offer, or none was lost", () => {
    expect(lostInvitationNotice(null, [])).toBeNull();
    expect(lostInvitationNotice(lost, [{ kind: "invitation", id: "i", slug: "acme", name: "Acme", role: "member", invitedBy: "" }])).toBeNull();
  });

  it("W1: the last one gone turns into naming an organization", () => {
    expect(lostInvitationNotice(lost, [])).toEqual({ tone: "info", text: "Your invitation to Acme is no longer available. It may have been withdrawn." });
  });

  it("W4: others left stay on the list with an error", () => {
    expect(lostInvitationNotice(lost, [{ kind: "member", slug: "globex", name: "Globex" }])).toEqual({
      tone: "error",
      text: "You can’t join Acme anymore. Its invitation was withdrawn, so we refreshed the list.",
    });
  });
});

describe("welcomeHeading", () => {
  const inv = (slug: string): WelcomeCard => ({ kind: "invitation", id: slug, slug, name: slug.toUpperCase(), role: "member", invitedBy: "Amit" });
  const mem = (slug: string): WelcomeCard => ({ kind: "member", slug, name: slug.toUpperCase(), role: "admin" });

  it("one invitation names it", () => {
    expect(welcomeHeading([inv("acme")]).title).toBe("Join ACME");
  });

  it("W3: several invitations", () => {
    expect(welcomeHeading([inv("acme"), inv("initech")])).toEqual({
      title: "Join your team",
      lead: "You’ve been invited to 2 organizations. Pick one to start with; you can join the other later.",
    });
  });

  it("W2: invitations next to organizations you're in", () => {
    expect(welcomeHeading([inv("acme"), mem("globex")])).toEqual({
      title: "Choose where to start",
      lead: "You have an invitation and an organization you already belong to.",
    });
    expect(welcomeHeading([inv("a"), inv("b"), mem("c"), mem("d")]).lead).toBe("You have 2 invitations and 2 organizations you already belong to.");
  });

  it("only memberships", () => {
    expect(welcomeHeading([mem("globex"), mem("acme")]).title).toBe("Choose an organization");
  });
});
