// `/auth/callback` against the fake identity (e2e-fake/fake-identity.ts): the UI server redeems a
// one-time handoff code, seals the session cookie and redirects, and refuses a code twice or a
// `next` that points off this origin. Organization SSO is the flow that reaches it (sso.spec.ts
// drives that end to end); these tests pin the callback's own behaviour.
//
// Google and GitHub sign-in is gone, API and all, so the pages are also checked for having no
// provider button left to press.
import { expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const SESSION_COOKIE = "apilens_session";

async function sessionCookie(page: import("@playwright/test").Page) {
  return (await page.context().cookies()).find((c) => c.name === SESSION_COOKIE);
}

/** A handoff code from the fake identity whose bundle carries `next` as given. */
async function handoffCode(next: string): Promise<string> {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next }),
  });
  return ((await res.json()) as { code: string }).code;
}

// Review Focus: a GitHub button reappearing on either page is a regression; Google is back as
// "Continue with Google". The stack is asserted present first, so a page that failed to render
// cannot pass by having no buttons at all.
for (const path of ["/sign-in", "/sign-up"] as const) {
  test(`${path} offers Google but no GitHub button`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("a.ah-btn, button.ah-btn").filter({ hasText: /Continue with/ }).first()).toBeVisible();
    await expect(page.locator('a[href*="/auth/oauth/"]')).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Continue with Google" })).toHaveCount(1);
    await expect(page.getByRole("link", { name: /GitHub/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Google|GitHub/ })).toHaveCount(0);
  });
}

test("a handoff code signs in, seals an httpOnly cookie and lands on next", async ({ page }) => {
  const code = await handoffCode("/project/acme/requests");
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === "/project/acme/requests");
  expect((await sessionCookie(page))?.httpOnly).toBe(true);
  expect(page.url()).not.toContain("code=");
});

test("?error= on /auth/callback goes back to /sign-in", async ({ page }) => {
  await page.goto("/auth/callback?error=oauth_email_unverified");
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("error") === "oauth_email_unverified");
  await expect(page.getByText("That provider account has no verified email.", { exact: false })).toBeVisible();
});

test("a used handoff code cannot sign in twice", async ({ page }) => {
  const code = await handoffCode("/project/acme/endpoints");
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === "/project/acme/endpoints");
  await page.context().clearCookies();
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("error") === "invalid_token");
  expect(await sessionCookie(page)).toBeUndefined();
});

test.describe("open redirects through next", () => {
  for (const next of ["//evil.example/x", "/\\evil.example/x", "https://evil.example/x", "javascript:alert(1)"]) {
    test(`the callback ignores a handoff next=${next}`, async ({ page }) => {
      const code = await handoffCode(next);
      await page.goto(`/auth/callback?${new URLSearchParams({ code, next })}`);
      // `/` for a signed-in user, which the gate sends on to onboarding: never off this origin.
      expect(new URL(page.url()).host).toBe("localhost:3210");
      expect(await sessionCookie(page)).toBeTruthy();
    });
  }
});
