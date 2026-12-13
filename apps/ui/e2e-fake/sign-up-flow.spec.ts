// Sign-up in Supabase's shape against the fake identity (e2e-fake/fake-identity.ts): the form asks
// for a work email only; an account that arrives without a name (an emailed code, not Google or
// SSO) is asked for it once, after the code. The fake's email code is 211226. It keeps one profile,
// which these tests change, so they run one after another and put it back.
import { expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";

async function fakeProfile(body: Record<string, unknown> = {}) {
  await fetch(`${IDENTITY}/__fake/profile`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

test.describe.configure({ mode: "serial" });
test.afterAll(async () => {
  await fakeProfile();
});

test("signing up asks only for a work email; the name comes once, after the code", async ({ page }) => {
  await fakeProfile({ name: "" });
  await page.goto("/sign-up");
  await expect(page.getByLabel("First name")).toHaveCount(0);
  await expect(page.getByLabel("Last name")).toHaveCount(0);
  await expect(page.getByLabel("Work email")).toBeFocused();

  await page.getByLabel("Work email").fill("new.person@example.com");
  await page.getByRole("button", { name: "Continue with email" }).click();
  await page.waitForURL((url) => url.pathname === "/verify");
  await page.getByLabel("6-digit code").fill("211226");

  await page.waitForURL((url) => url.pathname === "/onboarding/name");
  await expect(page.getByLabel("First name")).toHaveValue("");
  await page.getByLabel("First name").fill("Grace");
  await page.getByLabel("Last name").fill("Hopper");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL((url) => url.pathname !== "/onboarding/name");
});

test("an account that already has a name goes straight on after the code", async ({ page }) => {
  await fakeProfile({ name: "Ada Lovelace" });
  await page.goto("/sign-up");
  await page.getByLabel("Work email").fill("ada@example.com");
  await page.getByRole("button", { name: "Continue with email" }).click();
  await page.waitForURL((url) => url.pathname === "/verify");
  await page.getByLabel("6-digit code").fill("211226");
  await page.waitForURL((url) => url.pathname !== "/verify");
  expect(new URL(page.url()).pathname).not.toBe("/onboarding/name");
});
