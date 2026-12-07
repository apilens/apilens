// The company SSO entry (Supabase's "Continue with SSO" and /sign-in-sso) against the fake identity
// (e2e-fake/fake-identity.ts): acme.example.com signs in through Acme's SSO; example.com has none.
// The fake IdP's page offers "Sign in" and "Cancel". No email is sent by any test here.
import { expect, test } from "@playwright/test";

const SSO_PAGE = "/sign-in-sso";

test("sign-in and sign-up both offer Continue with SSO, which keeps where you were going", async ({ page }) => {
  await page.goto("/sign-in?next=%2Fproject%2Fshop%2Ftraffic");
  await expect(page.getByRole("link", { name: "Continue with SSO" })).toHaveAttribute("href", `${SSO_PAGE}?next=%2Fproject%2Fshop%2Ftraffic`);
  await page.goto("/sign-up");
  await expect(page.getByRole("link", { name: "Continue with SSO" })).toHaveAttribute("href", SSO_PAGE);
});

test("the SSO page takes a work email to the organization's identity provider and signs in", async ({ page }) => {
  await page.goto(SSO_PAGE);
  await expect(page.getByRole("heading", { level: 1, name: "Sign in with SSO" })).toBeVisible();
  await page.getByLabel("Work email").fill("ada@acme.example.com");
  await page.getByRole("button", { name: "Continue" }).click();
  // The fake IdP's own page, then back into the app with a session.
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/auth/") && url.pathname !== SSO_PAGE && url.pathname !== "/sign-in");
});

test("a domain without SSO says so, and an empty field asks for an email", async ({ page }) => {
  await page.goto(SSO_PAGE);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Enter your work email to continue with SSO.")).toBeVisible();

  await page.getByLabel("Work email").fill("you@example.com");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Single sign-on isn’t set up for that email’s domain. Use another way to sign in.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Use another way to sign in" })).toHaveAttribute("href", "/sign-in");
});
