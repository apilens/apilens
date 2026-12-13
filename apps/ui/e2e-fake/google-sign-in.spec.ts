// "Continue with Google" against the fake identity, which reports Google as configured. The button is
// a navigation to identity's start URL; the Google round trip itself is covered by identity's tests.
import { expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const START = `${IDENTITY}/api/v1/auth/google/start`;

test("sign-in and sign-up offer Continue with Google above SSO, keeping where you were going", async ({ page }) => {
  await page.goto("/sign-in?next=%2Finvite%2Finv_globex");
  const google = page.getByRole("link", { name: "Continue with Google" });
  await expect(google).toHaveAttribute("href", `${START}?remember=true&next=%2Finvite%2Finv_globex`);
  const names = await page.locator(".au-provs").getByRole("link").allTextContents();
  expect(names.map((n) => n.trim())).toEqual(["Continue with Google", "Continue with SSO"]);

  await page.goto("/sign-up");
  await expect(page.getByRole("link", { name: "Continue with Google" })).toHaveAttribute("href", `${START}?remember=true`);
});

test("a cancelled Google sign-in says so on the sign-in page", async ({ page }) => {
  await page.goto("/sign-in?error=oauth_denied");
  await expect(page.getByText("Google sign-in was cancelled. Try again, or use another way to sign in.")).toBeVisible();
});
