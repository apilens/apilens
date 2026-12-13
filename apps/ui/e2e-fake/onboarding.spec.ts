// Onboarding guard (#326) against the fake identity: signed-out visitors go to sign-up and then
// Welcome, the only onboarding screen, browser back/forward still works, and a user who already
// belongs to an organization is offered it instead of a second one. The fake user's context has
// onboarding open until Welcome finishes it.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const WELCOME = "Welcome to APILens";
const PAGE = "/onboarding/welcome";

/** The redirect-based way in that the page still offers: an SSO domain's own button. */
async function ssoIn(page: Page) {
  await page.getByLabel("Work email").fill("ada@acme.example.com");
  await page.getByRole("link", { name: "Continue with Acme SSO" }).click();
}

/** Signs in through the fake handoff (a user who belongs to acme, onboarding open) and lands on Welcome. */
async function signIn(page: Page) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: PAGE }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === PAGE);
  // This user belongs to Acme, so Welcome greets them by it ("Welcome to Acme"), not by APILens.
  await expect(page.getByRole("heading", { level: 1, name: /^Welcome to / })).toBeVisible({ timeout: 20_000 });
}

async function orgsCreated(): Promise<string[]> {
  const res = await fetch(`${IDENTITY}/__fake/orgs-created`);
  return ((await res.json()) as { orgs: string[] }).orgs;
}

test("signed out → sign-up → Welcome, with no step bar anywhere", async ({ page }) => {
  await page.goto(PAGE);
  await page.waitForURL((url) => url.pathname === "/sign-up" && url.searchParams.get("next") === PAGE);
  await expect(page.locator(".ob-steps")).toHaveCount(0);

  await ssoIn(page);
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname === PAGE);
  await expect(page.getByRole("heading", { name: WELCOME })).toBeVisible();
  await expect(page.locator(".ob-steps")).toHaveCount(0);

  // Back/forward between onboarding and another page still works.
  await page.goto("/project/acme/requests");
  await page.goBack();
  await page.waitForURL((url) => url.pathname === PAGE);
  await expect(page.getByRole("heading", { name: WELCOME })).toBeVisible();
  await page.goForward();
  await page.waitForURL((url) => url.pathname === "/project/acme/requests");
});

// Review Focus: someone who already belongs to an organization (an invitation accepted at its
// link, or a second sign-in) sees it as a card to continue into, not a form for a second one.
test("a user who already belongs to an organization continues into it and no second one is created", async ({ page }) => {
  const before = await orgsCreated();
  await signIn(page);

  // One organization and nothing pending is not a choice, so Welcome asks for the name alone:
  // no radio group, and no way to start a second organization from here.
  await expect(page.getByTestId("welcome-org")).toHaveCount(0);
  await expect(page.getByTestId("welcome-create")).toHaveCount(0);
  await expect(page.getByRole("radiogroup", { name: "Organization" })).toHaveCount(0);
  await expect(page.getByLabel("Organization name")).toHaveCount(0);
  await expect(page.getByLabel("Full name")).toBeVisible();

  await page.getByRole("button", { name: "Continue to Acme" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/project/"));
  expect(await orgsCreated()).toEqual(before);

  // Onboarding is finished: Welcome now sends the user back to their project.
  await page.goto(PAGE);
  await page.waitForURL((url) => url.pathname.startsWith("/project/"));
});

// A settled user can still start an organization of their own, but only by naming it: the
// toggle once flipped the button to "Create organization" while the settled screen kept hiding
// the form, so one more click created an organization and a project with nothing asked.
test("a settled user who starts a new organization is asked to name it before anything is created", async ({ page }) => {
  const before = await orgsCreated();
  await signIn(page);
  await expect(page.getByRole("button", { name: "Continue to Acme" })).toBeVisible();

  await page.getByRole("button", { name: "Create a new organization instead" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Name your organization" })).toBeVisible();
  await expect(page.getByLabel("Organization name")).toBeVisible();
  expect(await orgsCreated()).toEqual(before);

  // And back again: the settled screen returns, with nothing created on the way.
  await page.getByRole("button", { name: "Join your team instead" }).click();
  await expect(page.getByRole("button", { name: "Continue to Acme" })).toBeVisible();
  await expect(page.getByLabel("Organization name")).toHaveCount(0);
  expect(await orgsCreated()).toEqual(before);
});

// The nine-step flow is gone: its addresses are no longer pages.
test("the old step addresses are gone", async ({ page }) => {
  await signIn(page);
  for (const step of ["about", "join", "create", "project", "instrument", "install", "waiting", "first-data", "invite"]) {
    const res = await page.goto(`/onboarding/${step}`);
    expect(res?.status(), step).toBe(404);
  }
});
