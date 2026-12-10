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
  await expect(detectors(page).getByRole("listitem")).toHaveCount(6);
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

const burst = (page: Page) => detectors(page).getByRole("listitem").filter({ hasText: "Client error burst" });

test("Latency regression and Traffic drop offer a Sensitivity, Error burn does not", async ({ page }) => {
  await signIn(page);
  for (const name of ["Latency regression", "Traffic drop"]) {
    await expect(page.getByLabel(`Sensitivity of ${name}`, { exact: true })).toHaveValue("medium");
  }
  await expect(page.getByLabel("Sensitivity of Error burn", { exact: true })).toHaveCount(0);
});

test("an admin sets a Sensitivity and overrides it for an app", async ({ page }) => {
  await signIn(page);
  await expect(burst(page).getByLabel("Sensitivity of Client error burst", { exact: true })).toHaveValue("medium");
  await burst(page).getByLabel("Sensitivity of Client error burst", { exact: true }).selectOption("high");
  await expect(burst(page).getByRole("status").first()).toHaveText("Client error burst sensitivity is high.");
  await page.reload();
  await expect(burst(page).getByLabel("Sensitivity of Client error burst", { exact: true })).toHaveValue("high");

  await burst(page).getByLabel("App to override for Client error burst").selectOption({ label: "Storefront" });
  await burst(page).getByLabel("Sensitivity of Client error burst for the app").selectOption("low");
  await burst(page).getByRole("button", { name: "Save override" }).click();
  await expect(burst(page).getByRole("list", { name: "App overrides of Client error burst" })).toContainText("Storefront: follows the project, sensitivity low");
  await burst(page).getByRole("button", { name: "Remove the Storefront override of Client error burst" }).click();
  await expect(burst(page).getByRole("list", { name: "App overrides of Client error burst" })).toHaveCount(0);
});

test("an admin adds and removes an Exclusion", async ({ page }) => {
  await signIn(page);
  const form = page.getByRole("form", { name: "Add an Exclusion" });
  await form.getByLabel("Exclude", { exact: true }).selectOption("endpoint");
  await form.getByLabel("Endpoint to exclude").fill("GET /orders/{id}");
  await form.getByRole("button", { name: "Add Exclusion" }).click();
  const list = page.getByRole("list", { name: "Exclusions" });
  await expect(list).toContainText("Error burn");
  await expect(list).toContainText("Endpoint GET /orders/{id}");
  await list.getByRole("button", { name: /Remove Exclusion/ }).click();
  await expect(list).toContainText("No Exclusions.");
});

test("an admin mutes a Detector and lifts the Mute", async ({ page }) => {
  await signIn(page);
  const form = page.getByRole("form", { name: "Add a Mute" });
  await form.getByLabel("Mute for").selectOption("240");
  await form.getByRole("button", { name: "Add Mute" }).click();
  const list = page.getByRole("list", { name: "Mutes" });
  await expect(list).toContainText("Error burn");
  await expect(list).toContainText("Active until");
  await list.getByRole("button", { name: /Lift the Mute/ }).click();
  await expect(list).toContainText("No Mutes.");

  const a11y = await new AxeBuilder({ page }).include("main").analyze();
  expect(a11y.violations).toEqual([]);
});

for (const role of ["member", "viewer"]) {
  test(`a ${role} sees Sensitivity, Exclusions and Mutes read-only`, async ({ page }) => {
    await post("/__fake/alerts", { reset: true });
    await signIn(page, role);
    await expect(burst(page)).toContainText("Sensitivity: Medium");
    await expect(page.getByLabel("Sensitivity of Client error burst", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("form", { name: "Add an Exclusion" })).toHaveCount(0);
    await expect(page.getByRole("form", { name: "Add a Mute" })).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Exclusions" })).toContainText("No Exclusions.");
    await expect(page.getByRole("list", { name: "Mutes" })).toContainText("No Mutes.");
  });
}
