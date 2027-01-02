import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_VIEW } from "./data";
import type { ContextOrg, UserContext } from "./identity";
import { HOME_SCREEN_CHOICES, HOME_SCREEN_VIEW, homeView, landingAfterJoin, landingFor, onboardingPath, orgLanding, sdkSetupPath, connectPath } from "./landing";

class Redirect extends Error {
  constructor(readonly location: string) {
    super(`redirect ${location}`);
  }
}

let payload: object | null = null;
const getContext = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Redirect(location);
  },
}));
vi.mock("./auth/server", () => ({
  getSession: async () => ({ payload, call: <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) }),
  getContext: (next: string) => getContext(next),
}));

const { default: Home } = await import("@/app/page");

const ACME: ContextOrg = {
  id: "o1",
  slug: "acme",
  name: "Acme",
  role: "owner",
  projects: [
    { id: "p1", slug: "shop", name: "shop", environments: ["production"], app_count: 1, role: "admin" as const },
    { id: "p2", slug: "billing", name: "billing", environments: ["production"], app_count: 1, role: "admin" as const },
  ],
};

function ctx(over: Partial<UserContext> = {}, prefs: UserContext["user"]["preferences"] = {}): UserContext {
  return {
    user: {
      id: "u1",
      email: "grace@example.com",
      email_verified: true,
      name: "Grace Hopper",
      avatar_url: null,
      preferences: prefs,
      onboarding: { step: null, completed: true },
      created_at: "2026-11-01T00:00:00Z",
    },
    orgs: [ACME],
    last_project_slug: "billing",
    onboarding: { step: null, completed: true },
    capabilities: {},
    ...over,
  };
}

describe("landingFor", () => {
  it("sends a user without an organization to Welcome", () => {
    expect(landingFor(ctx({ orgs: [], last_project_slug: null, onboarding: { step: "welcome", completed: false } }))).toBe(
      "/onboarding/welcome",
    );
  });

  it("opens the organizations list, never the last project", () => {
    expect(landingFor(ctx())).toBe("/organizations");
    expect(landingFor(ctx({ last_project_slug: null }))).toBe("/organizations");
    expect(landingFor(ctx({ last_project_slug: "gone" }))).toBe("/organizations");
  });

  it("the home screen preference does not pick a project at sign-in", () => {
    for (const home of ["endpoints", "requests", "exceptions"] as const) {
      expect(landingFor(ctx({}, { home }))).toBe("/organizations");
    }
  });

  it("opens the list with several organizations, never one of them", () => {
    const BETA = { ...ACME, id: "o2", slug: "beta", name: "Beta" };
    expect(landingFor(ctx({ orgs: [ACME, BETA], last_project_slug: "billing" }))).toBe("/organizations");
  });

  it("an organization with projects opens the list even before onboarding is marked done", () => {
    expect(landingFor(ctx({ onboarding: { step: "welcome", completed: false } }))).toBe("/organizations");
  });

  it("an organization without projects resumes onboarding, or opens the list once onboarded", () => {
    const empty = { ...ACME, projects: [] };
    expect(landingFor(ctx({ orgs: [empty], last_project_slug: null, onboarding: { step: "welcome", completed: false } }))).toBe(
      "/onboarding/welcome",
    );
    expect(landingFor(ctx({ orgs: [empty], last_project_slug: null }))).toBe("/organizations");
  });
});

describe("homeView", () => {
  it.each([
    ["endpoints", "traffic"],
    ["requests", "explore"],
    // Errors is "Coming soon": the Exceptions pick opens Traffic until it ships.
    ["exceptions", "traffic"],
  ] as const)("home screen %s opens %s", (home, view) => {
    expect(HOME_SCREEN_VIEW[home]).toBe(view);
    expect(homeView(ctx({}, { home }))).toBe(view);
  });

  it("the default home view is a live page, never a Coming soon one", () => {
    expect(HOME_VIEW).toBe("traffic");
    expect(homeView(ctx())).toBe("traffic");
  });

  it("offers only home screens whose page is live", () => {
    expect(HOME_SCREEN_CHOICES.map((c) => c.id)).toEqual(["endpoints", "requests"]);
  });

  it("an unknown home preference opens the default view", () => {
    expect(homeView(ctx({}, { home: "explore" as never }))).toBe(HOME_VIEW);
    expect(homeView(ctx({}, { home: "dashboard" as never }))).toBe(HOME_VIEW);
  });
});

describe("sdkSetupPath", () => {
  it("is the project's Settings > SDK setup", () => {
    expect(sdkSetupPath("billing")).toBe("/project/billing/settings/sdk");
  });
});

describe("orgLanding (/org)", () => {
  const BETA = { ...ACME, id: "o2", slug: "beta", name: "Beta", projects: [{ ...ACME.projects[0], id: "p3", slug: "web" }] };

  it("opens the organizations list, not the last project's organization", () => {
    expect(orgLanding(ctx({ orgs: [ACME, BETA], last_project_slug: "web" }))).toBe("/organizations");
    expect(orgLanding(ctx({ orgs: [BETA], last_project_slug: null }))).toBe("/organizations");
  });

  it("sends a user without an organization to onboarding", () => {
    expect(orgLanding(ctx({ orgs: [], last_project_slug: null, onboarding: { step: "welcome", completed: false } }))).toBe("/onboarding/welcome");
  });
});

describe("landingAfterJoin", () => {
  const orgWith = (projects: string[]): ContextOrg => ({
    ...ACME,
    projects: projects.map((slug, i) => ({ id: `p${i}`, slug, name: slug, environments: ["production"], app_count: 0, role: "editor" as const })),
  });

  it("opens the joined organization's first project", () => {
    expect(landingAfterJoin(orgWith(["payments", "shop"]))).toBe("/project/payments/traffic");
  });

  it("opens the organization itself when it has no project", () => {
    expect(landingAfterJoin(orgWith([]))).toBe("/org/acme");
  });
});

describe("onboardingPath", () => {
  it("is the Welcome page", () => {
    expect(onboardingPath()).toBe("/onboarding/welcome");
  });
});

describe("/ (app/page.tsx)", () => {
  beforeEach(() => {
    payload = { access: "a", refresh: "r", exp: 0, remember: false, uid: "u1" };
    getContext.mockReset();
  });

  it("signed out → /sign-in", async () => {
    payload = null;
    await expect(Home()).rejects.toEqual(new Redirect("/sign-in"));
    expect(getContext).not.toHaveBeenCalled();
  });

  it("signed in without an organization → onboarding at the stored step", async () => {
    getContext.mockResolvedValue(ctx({ orgs: [], last_project_slug: null, onboarding: { step: "welcome", completed: false } }));
    await expect(Home()).rejects.toEqual(new Redirect("/onboarding/welcome"));
    expect(getContext).toHaveBeenCalledWith("/");
  });

  it("signed in with organizations → the organizations list, whatever the last project", async () => {
    getContext.mockResolvedValue(ctx({}, { home: "requests" }));
    await expect(Home()).rejects.toEqual(new Redirect("/organizations"));
  });
});

describe("connectPath", () => {
  it("opens Connect an app for the project", () => {
    expect(connectPath("billing")).toBe("/project/billing/apps/new");
  });
});
