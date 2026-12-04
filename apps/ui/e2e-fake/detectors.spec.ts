// Detectors (project settings) against the fake identity (e2e-fake/fake-identity.ts), which plays
// the Detectors API: Error burn is on until an admin turns it off, and writes answer 403 without
// alerts.manage. `/__fake/sections` plays the Detectors switch.
import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = `http://localhost:${process.env.FAKE_IDENTITY_PORT ?? 18080}`;
const PATH = "/project/shop/settings/detectors";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, role?: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: PATH, ...(role ? { role } : {}) }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === PATH);
}

const detectors = (page: Page) => page.getByRole("list", { name: "Detectors" });
const errorBurn = (page: Page) => detectors(page).getByRole("listitem").filter({ hasText: "Error burn" });

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { detectors: true });
});

test.afterEach(async () => {
  await post("/__fake/sections", {});
});

test("an admin lists Error burn and turns it off and on", async ({ page }) => {
  await signIn(page);
  await expect(page.locator("header.ph").getByRole("heading", { level: 2, name: "Detectors" })).toBeVisible();
  await expect(detectors(page).getByRole("listitem")).toHaveCount(5);
  await expect(detectors(page).getByRole("listitem").filter({ hasText: "Client error burst" })).toContainText("On");
  await expect(page.getByRole("list", { name: "Learning period" })).toHaveCount(0);
  await expect(errorBurn(page)).toContainText("On");
  await expect(page.getByRole("navigation", { name: "Project settings" }).getByRole("link", { name: "Detectors" })).toBeVisible();

  await errorBurn(page).getByRole("button", { name: "Turn off Error burn" }).click();
  await expect(errorBurn(page).getByRole("status")).toHaveText("Error burn is off.");
  await expect(errorBurn(page)).toContainText("Off");

  await page.reload();
  await expect(errorBurn(page)).toContainText("Off");

  await errorBurn(page).getByRole("button", { name: "Turn on Error burn" }).click();
  await expect(errorBurn(page).getByRole("status")).toHaveText("Error burn is on.");

  const a11y = await new AxeBuilder({ page }).include("main").analyze();
  expect(a11y.violations).toEqual([]);
});

test("an app in its Learning period shows when it ends", async ({ page }) => {
  await post("/__fake/alerts", { detector_learning: true });
  await signIn(page);
  await expect(page.getByRole("list", { name: "Learning period" })).toContainText("Storefront · production: learning until 2026-12-05 10:00 UTC");
});

for (const role of ["member", "viewer"]) {
  test(`a ${role} sees Error burn read-only`, async ({ page }) => {
    await signIn(page, role);
    await expect(errorBurn(page)).toContainText("On");
    await expect(page.getByText("You can see these Detectors but not change them.")).toBeVisible();
    await expect(page.getByRole("button", { name: /Turn o(n|ff)/ })).toHaveCount(0);
  });
}

test("with the switch off it says Coming soon", async ({ page }) => {
  await post("/__fake/sections", {});
  await signIn(page);
  await expect(page.getByText("Coming soon")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Detectors" })).toBeVisible();
  await expect(detectors(page)).toHaveCount(0);
});
