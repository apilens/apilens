import { describe, expect, it, vi } from "vitest";
import type { ContextOrg, InvitationAccepted, InvitationGone, OnboardingState, UserContext } from "./identity";
import { RESEND_COOLDOWN_MS, acceptInvitation, acceptOutcomeView, ago, firstName, inviteBrokenView, inviteGoneView, isGone, joinedWhen, shortDay, acceptPath, expiresIn, formatDay, formatWait, invitationsError, inviteAuthPath, invitePath, inviteProblem, inviteTokenFromNext, invitedLanding, invitedProjectName, inviterName, isExpired, lastSentAt, resendWait } from "./invitations";

const created = "2026-11-04T10:00:00Z";
const at = (iso: string) => Date.parse(iso);

describe("resend cooldown", () => {
  it("counts from the last email: resent_at, else created_at", () => {
    expect(lastSentAt({ created_at: created, resent_at: null })).toBe(at(created));
    expect(lastSentAt({ created_at: created, resent_at: "2026-11-04T11:00:00Z" })).toBe(at("2026-11-04T11:00:00Z"));
  });

  it("waits five minutes after the last email", () => {
    const inv = { created_at: created, resent_at: null };
    expect(resendWait(inv, at(created))).toBe(RESEND_COOLDOWN_MS);
    expect(resendWait(inv, at("2026-11-04T10:03:00Z"))).toBe(2 * 60_000);
    expect(resendWait(inv, at("2026-11-04T10:05:00Z"))).toBe(0);
    expect(resendWait(inv, at("2026-11-05T10:00:00Z"))).toBe(0);
    expect(resendWait({ created_at: "garbage", resent_at: null }, 0)).toBe(0);
  });

  it("formats a wait as m:ss, rounding up", () => {
    expect(formatWait(RESEND_COOLDOWN_MS)).toBe("5:00");
    expect(formatWait(245_001)).toBe("4:06");
    expect(formatWait(9_000)).toBe("0:09");
    expect(formatWait(-1)).toBe("0:00");
  });
});

describe("display", () => {
  it("knows when the link expired", () => {
    const inv = { expires_at: "2026-11-11T10:00:00Z" };
    expect(isExpired(inv, at("2026-11-11T09:59:59Z"))).toBe(false);
    expect(isExpired(inv, at("2026-11-11T10:00:00Z"))).toBe(true);
    expect(isExpired({ expires_at: "" }, 0)).toBe(false);
  });

  it("formats days in UTC", () => {
    expect(formatDay("2026-11-11T23:30:00Z", "UTC")).toBe("Nov 11, 2026");
    expect(formatDay("2026-11-11T23:30:00Z", "Asia/Kolkata")).toBe("Nov 12, 2026");
    expect(formatDay("nope", "UTC")).toBe("Unknown");
  });

  it("names the inviter", () => {
    expect(inviterName({ invited_by: { id: "u", email: "ada@example.com", name: "Ada Admin" } })).toBe("Ada Admin");
    expect(inviterName({ invited_by: { id: "u", email: "ada@example.com", name: " " } })).toBe("ada@example.com");
    expect(inviterName({})).toBe("—");
  });
});

describe("invitationsError", () => {
  it("has a sentence for every documented code", () => {
    for (const code of ["invite_expired", "rate_limited", "forbidden", "not_found", "invalid_request", "network_error"]) {
      expect(invitationsError(code)).not.toBe(invitationsError("something_new"));
    }
  });
});

const ACME: ContextOrg = {
  id: "o1",
  slug: "acme",
  name: "Acme",
  role: "owner",
  projects: [{ id: "p1", slug: "shop", name: "shop", environments: ["production"], app_count: 1, role: "admin" as const }],
};
const GLOBEX: ContextOrg = {
  id: "o2",
  slug: "globex",
  name: "Globex",
  role: "member",
  projects: [{ id: "p2", slug: "storefront", name: "storefront", environments: ["production"], app_count: 1, role: "admin" as const }],
};

function ctx(onboarding: OnboardingState, orgs: ContextOrg[] = []): UserContext {
  return {
    user: {
      id: "u1",
      email: "grace@example.com",
      email_verified: true,
      name: "Grace Hopper",
      avatar_url: null,
      preferences: {},
      onboarding,
      created_at: "2026-11-01T00:00:00Z",
    },
    orgs,
    last_project_slug: null,
    // The context's own onboarding carries no answers; the user's stored object does.
    onboarding: { step: onboarding.step, completed: onboarding.completed },
    capabilities: {},
  };
}

describe("paths", () => {
  it("encode the token", () => {
    expect(invitePath("a/b?c")).toBe("/invite/a%2Fb%3Fc");
    expect(acceptPath("a/b?c")).toBe("/api/invitations/a%2Fb%3Fc/accept");
  });

  it("sign up by default, sign in when the device remembers an account, then come back", () => {
    expect(inviteAuthPath("tok", false)).toBe(`/sign-up?next=${encodeURIComponent("/invite/tok")}`);
    expect(inviteAuthPath("tok", true)).toBe(`/sign-in?next=${encodeURIComponent("/invite/tok")}`);
  });
});

describe("inviteProblem", () => {
  it.each([
    "invite_expired",
    "invalid_token",
    "invite_email_mismatch",
    "invite_email_unverified",
    "invite_malformed",
    "invite_accepted",
    "invite_revoked",
    "invite_replaced",
    "org_deleted",
    "rate_limited",
  ])("keeps %s", (code) => {
    expect(inviteProblem(code)).toBe(code);
  });

  it("tells the codes of a dead link apart", () => {
    expect(isGone("invite_revoked")).toBe(true);
    expect(isGone("invite_email_mismatch")).toBe(false);
  });

  it.each([null, undefined, "", "server_error"])("%j is a generic error", (code) => {
    expect(inviteProblem(code)).toBe("error");
  });
});

describe("invitedLanding", () => {
  it("opens the organization's first project, or its settings without one", () => {
    const c = ctx({ step: "about", completed: false }, [GLOBEX]);
    expect(invitedLanding(c, GLOBEX)).toBe("/project/storefront/traffic");
    expect(invitedLanding(c, { ...GLOBEX, projects: [] })).toBe("/org/globex");
  });
});

describe("invited project (#809)", () => {
  const CHECKOUT = { id: "p3", slug: "checkout", name: "Checkout", environments: ["production"], app_count: 0, role: "viewer" as const };
  const WITH_CHECKOUT: ContextOrg = { ...GLOBEX, projects: [...GLOBEX.projects, CHECKOUT] };
  const accepted = { org: { id: "o2", slug: "globex", name: "Globex", role: "member" as const }, joined: true };

  it("names the project only when the invitation carries exactly one", () => {
    expect(invitedProjectName({ projects: [{ name: "Checkout", role: "viewer" }] })).toBe("Checkout");
    expect(invitedProjectName({ projects: [{ name: "A", role: "viewer" }, { name: "B", role: "editor" }] })).toBeUndefined();
    expect(invitedProjectName({ projects: null })).toBeUndefined();
    expect(invitedProjectName(null)).toBeUndefined();
  });

  it("after onboarding: opens the invited project, not the organization's first", async () => {
    const next = await acceptInvitation({
      accept: async () => accepted,
      context: async () => ctx({ step: null, completed: true }, [WITH_CHECKOUT]),
      updateOnboarding: vi.fn(),
      projectName: "Checkout",
    });
    expect(next).toBe("/project/checkout/traffic");
  });

  it("while onboarding: finishes it and opens the project the invitation named", async () => {
    const updateOnboarding = vi.fn().mockResolvedValue({});
    const next = await acceptInvitation({ accept: async () => accepted, context: async () => ctx({ step: null, completed: false }, [WITH_CHECKOUT]), updateOnboarding, projectName: "Checkout" });
    expect(next).toBe("/project/checkout/traffic");
    expect(updateOnboarding).toHaveBeenCalledWith({ step: "done", completed: true, answers: { org_slug: "globex", project_slug: "checkout" } });
    const c = ctx({ step: "about", completed: false, answers: { org_slug: "globex", project_slug: "checkout" } }, [WITH_CHECKOUT]);
    expect(invitedLanding(c, WITH_CHECKOUT)).toBe("/project/checkout/traffic");
  });

  it("waits for the invited project to reach the context: its grant lands just after accepting", async () => {
    vi.useFakeTimers();
    try {
      const context = vi.fn()
        .mockResolvedValueOnce(ctx({ step: null, completed: false }, [GLOBEX]))
        .mockResolvedValue(ctx({ step: null, completed: false }, [WITH_CHECKOUT]));
      const updateOnboarding = vi.fn().mockResolvedValue({});
      const pending = acceptInvitation({ accept: async () => accepted, context, updateOnboarding, projectName: "Checkout" });
      await vi.runAllTimersAsync();
      expect(await pending).toBe("/project/checkout/traffic");
      expect(updateOnboarding).toHaveBeenCalledWith({ step: "done", completed: true, answers: { org_slug: "globex", project_slug: "checkout" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the organization's first project when the named one is not in it", async () => {
    vi.useFakeTimers();
    let next: Promise<string>;
    try {
      next = acceptInvitation({ accept: async () => accepted, context: async () => ctx({ step: null, completed: true }, [GLOBEX]), updateOnboarding: vi.fn(), projectName: "Checkout" });
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
    expect(await next).toBe("/project/storefront/traffic");
    const c = ctx({ step: "about", completed: false, answers: { org_slug: "globex", project_slug: "shop" } }, [ACME, GLOBEX]);
    expect(invitedLanding(c, GLOBEX)).toBe("/project/storefront/traffic");
  });
});

describe("acceptInvitation", () => {
  const accepted = { org: { id: "o2", slug: "globex", name: "Globex", role: "member" as const }, joined: true };

  it("while onboarding: joining finishes onboarding and opens the organization's project", async () => {
    // Joining is all of onboarding for someone invited: no Welcome screen whose one button continues in.
    const updateOnboarding = vi.fn().mockResolvedValue({});
    const next = await acceptInvitation({
      accept: async () => accepted,
      context: async () => ctx({ step: null, completed: false }, [GLOBEX]),
      updateOnboarding,
    });
    expect(next).toBe("/project/storefront/traffic");
    expect(updateOnboarding).toHaveBeenCalledWith({ step: "done", completed: true, answers: { org_slug: "globex" } });
  });

  it("after onboarding: opens the organization's first project and leaves onboarding alone", async () => {
    const updateOnboarding = vi.fn();
    const next = await acceptInvitation({
      accept: async () => ({ ...accepted, joined: false }),
      context: async () => ctx({ step: "invite", completed: true }, [ACME, GLOBEX]),
      updateOnboarding,
    });
    expect(next).toBe("/project/storefront/traffic");
    expect(updateOnboarding).not.toHaveBeenCalled();
  });

  it("propagates identity's errors without touching onboarding", async () => {
    const err = Object.assign(new Error("mismatch"), { code: "invite_email_mismatch" });
    const context = vi.fn();
    const updateOnboarding = vi.fn();
    await expect(acceptInvitation({ accept: async () => Promise.reject(err), context, updateOnboarding })).rejects.toBe(err);
    expect(context).not.toHaveBeenCalled();
    expect(updateOnboarding).not.toHaveBeenCalled();
  });
});

describe("expiresIn", () => {
  const now = Date.parse("2026-11-04T12:00:00Z");
  it.each([
    ["2026-11-11T12:00:00Z", "Expires in 7 days"],
    ["2026-11-11T11:59:00Z", "Expires in 7 days"],
    ["2026-11-05T13:00:00Z", "Expires in 1 day"],
    ["2026-11-05T11:00:00Z", "Expires in 23 hours"],
    ["2026-11-04T13:00:00Z", "Expires in 1 hour"],
    ["2026-11-04T12:30:00Z", "Expires within the hour"],
    ["not a date", "Expires within the hour"],
  ])("%s → %s", (at, text) => {
    expect(expiresIn(at, now)).toBe(text);
  });
});

describe("inviteTokenFromNext", () => {
  it("reads the token out of an invitation landing path", () => {
    expect(inviteTokenFromNext("/invite/abc123")).toBe("abc123");
    expect(inviteTokenFromNext(`/invite/${encodeURIComponent("a/b+c")}`)).toBe("a/b+c");
  });

  it("ignores a query or fragment after the token", () => {
    expect(inviteTokenFromNext("/invite/abc123?x=1")).toBe("abc123");
    expect(inviteTokenFromNext("/invite/abc123#f")).toBe("abc123");
  });

  it("is undefined for anything that is not an invitation landing", () => {
    for (const p of [undefined, "", "/", "/invite", "/invite/", "/project/shop/traffic", "//invite/abc", "https://evil.test/invite/abc", "/invite/a/b"]) {
      expect(inviteTokenFromNext(p), `${p}`).toBeUndefined();
    }
  });
});

describe("dates of the invitation states", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  it.each([
    ["2026-12-10T11:59:30Z", "just now"],
    ["2026-12-10T11:58:00Z", "2 minutes ago"],
    ["2026-12-10T11:00:00Z", "1 hour ago"],
    ["2026-12-09T10:00:00Z", "yesterday"],
    ["2026-12-01T10:00:00Z", "on 1 Dec"],
    ["nope", "a while ago"],
  ])("ago(%s) = %s", (iso, text) => {
    expect(ago(iso, now)).toBe(text);
  });

  it("says when you joined", () => {
    expect(joinedWhen("2026-12-10T11:59:50Z", now)).toBe("Joined just now");
    expect(joinedWhen("2026-12-10T08:00:00Z", now)).toBe("Joined today");
    expect(joinedWhen("2026-11-12T08:00:00Z", now)).toBe("Joined on 12 Nov");
    expect(shortDay("2026-12-09T23:00:00Z")).toBe("9 Dec");
  });

  it("uses the first name, or the whole address", () => {
    expect(firstName("Amit Shah")).toBe("Amit");
    expect(firstName("amit@acme.dev")).toBe("amit@acme.dev");
    expect(firstName("  ")).toBe("");
  });
});

describe("inviteGoneView", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const gone = (extra: Partial<InvitationGone> = {}): InvitationGone => ({
    org_name: "Acme",
    org_slug: "acme",
    inviter_name: "Amit Shah",
    email_masked: "n***@acme.dev",
    at: "2026-12-09T09:00:00Z",
    ...extra,
  });
  const opts = { token: "t0k", signedIn: true, now };

  it("I8: back on the link you joined with", () => {
    const v = inviteGoneView(
      "invite_accepted",
      gone({ at: "2026-12-10T11:58:00Z", accepted_by_you: true, role: "member", projects: [{ name: "payments-api", role: "editor" }] }),
      opts,
    );
    expect(v.title).toBe("You’re in Acme");
    expect(v.lead).toBe("You joined 2 minutes ago with this invitation.");
    expect(v.rows).toEqual([{ icon: "done", title: "Member · payments-api Editor", hint: "Joined today", tone: "ok" }]);
    expect(v.primary).toMatchObject({ label: "Open Acme", href: "/org/acme" });
  });

  it("someone else's used link offers sign-in, not the organization", () => {
    const v = inviteGoneView("invite_accepted", gone(), { ...opts, signedIn: false });
    expect(v.title).toBe("This invitation was already used");
    expect(v.primary).toBeUndefined();
    expect(v.quiet).toMatchObject({ label: "Sign in", href: "/sign-in?next=%2Finvite%2Ft0k" });
  });

  it("I9: expired, with a mail to the inviter", () => {
    const v = inviteGoneView("invite_expired", gone({ inviter_email: "amit@acme.dev" }), opts);
    expect(v.title).toBe("This invitation expired");
    expect(v.lead).toBe("It was valid for 7 days. Ask Amit Shah to send a new one.");
    expect(v.rows).toEqual([{ icon: "clock", title: "Expired 9 Dec", hint: "Sent by Amit Shah", tone: "warn" }]);
    expect(v.primary).toMatchObject({ label: "Email Amit Shah", href: "mailto:amit@acme.dev", secondary: true });
    expect(v.quiet?.label).toBe("Go to your organizations");
  });

  it("I10: replaced by a newer link", () => {
    const v = inviteGoneView("invite_replaced", gone({ expires_at: "2026-12-16T09:00:00Z", inviter_email: "amit@acme.dev" }), opts);
    expect(v.title).toBe("There’s a newer invitation");
    expect(v.lead).toBe("Amit Shah sent you a fresh link on 9 Dec. Use the newest email from APILens.");
    expect(v.rows).toEqual([{ icon: "mail", title: "n***@acme.dev", hint: "Expires in 6 days" }]);
    expect(v.quiet).toMatchObject({ lead: "Can’t find it?", label: "Ask Amit to resend", href: "mailto:amit@acme.dev" });
  });

  it("I11: withdrawn", () => {
    const v = inviteGoneView("invite_revoked", gone(), opts);
    expect(v.title).toBe("This invitation was withdrawn");
    expect(v.lead).toBe("An admin of Acme cancelled it. If that’s unexpected, ask them for a new one.");
    expect(inviteGoneView("invite_revoked", gone(), { ...opts, signedIn: false }).quiet).toBeUndefined();
  });

  it("I12: organization deleted", () => {
    const out = inviteGoneView("org_deleted", gone(), { ...opts, signedIn: false });
    expect(out.title).toBe("Acme no longer exists");
    expect(out.primary).toMatchObject({ label: "Create your own organization", href: "/sign-up" });
    expect(out.quiet).toMatchObject({ lead: "Already have one?", label: "Sign in" });
    expect(inviteGoneView("org_deleted", gone(), opts).primary?.href).toBe("/onboarding/welcome");
  });

  it("copes without the invitation member", () => {
    expect(inviteGoneView("invite_expired", null, opts).title).toBe("This invitation expired");
    expect(inviteGoneView("invite_replaced", null, opts).quiet).toBeUndefined();
  });
});

describe("inviteBrokenView", () => {
  it("I13: an incomplete link never offers a retry", () => {
    const v = inviteBrokenView("invite_malformed");
    expect(v.title).toBe("This link is incomplete");
    expect(v.primary).toBeUndefined();
  });

  it("I15: the server failed", () => {
    expect(inviteBrokenView("error").title).toBe("We couldn’t open this invitation");
  });
});

describe("acceptOutcomeView", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const base: InvitationAccepted = {
    org: { id: "o1", slug: "acme", name: "Acme", role: "member", created_at: "2026-01-01T00:00:00Z" } as InvitationAccepted["org"],
    joined: true,
    invited_role: "member",
    member_since: "2026-12-10T12:00:00Z",
    projects: [],
    skipped_projects: [],
  };

  it("a plain join needs no screen", () => {
    expect(acceptOutcomeView(base, now)).toBeNull();
  });

  it("I7: already a member keeps their role", () => {
    const v = acceptOutcomeView(
      { ...base, joined: false, already_member: true, org: { ...base.org, role: "admin" }, member_since: "2026-11-12T09:00:00Z" },
      now,
    );
    expect(v?.title).toBe("You’re already in Acme");
    expect(v?.lead).toBe("Your role stays Admin. This invitation would have made you a Member, so nothing changed.");
    expect(v?.rows).toEqual([{ icon: "done", title: "Admin since 12 Nov", hint: "Your role in Acme", tone: "ok" }]);
  });

  it("I16: joined, but a full project was skipped", () => {
    const v = acceptOutcomeView(
      { ...base, skipped_projects: [{ name: "payments-api", slug: "payments-api", role: "editor", reason: "member_limit", limit: 50 }] },
      now,
    );
    expect(v?.title).toBe("You’re in Acme");
    expect(v?.lead).toBe("payments-api already has 50 members, so you weren’t added to it. Ask an Acme admin to make room or give you access.");
    expect(v?.rows?.map((r) => r.title)).toEqual(["Member of Acme", "payments-api · not added"]);
    expect(v?.rows?.[0].hint).toBe("Joined just now");
  });
});
