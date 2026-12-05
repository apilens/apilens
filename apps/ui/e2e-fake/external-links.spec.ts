// External links (Incidents ticket 24) against the fake identity: an editor pastes a GitHub issue
// and a plain URL onto an Incident and an Issue, sees them recognised, removes one, and the
// Incident Timeline records both changes. Viewers read the links but get no controls.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const INCIDENT = "/project/shop/incidents/1";
const ISSUE = "/project/shop/errors/0a1b2c3d-0000-4000-8000-000000000001";
const GITHUB = "https://github.com/acme/shop/issues/42";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string, role: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next, role }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next);
}

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true, errors: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

async function addAndRemove(page: Page) {
  const links = page.getByRole("region", { name: "External links" });
  await links.getByLabel("Link URL").fill(GITHUB);
  await links.getByLabel("Link title").fill("Fix the cart");
  await links.getByRole("button", { name: "Add link" }).click();
  await expect(links.getByRole("link", { name: "Fix the cart" })).toHaveAttribute("href", GITHUB);
  await expect(links).toContainText("GitHub acme/shop#42");

  await links.getByLabel("Link URL").fill("https://tracker.example.com/T-7");
  await links.getByRole("button", { name: "Add link" }).click();
  await expect(links.getByRole("link", { name: "https://tracker.example.com/T-7" })).toBeVisible();

  await links.getByLabel("Link URL").fill("ftp://example.com/x");
  await links.getByRole("button", { name: "Add link" }).click();
  await expect(links.getByRole("status")).toContainText("full http or https address");
  await expect(links.getByRole("listitem")).toHaveCount(2);

  await links.getByRole("button", { name: "Remove link https://tracker.example.com/T-7" }).click();
  await expect(links.getByRole("listitem")).toHaveCount(1);
  await expect(links.getByRole("link", { name: "Fix the cart" })).toBeVisible();
}

test("an editor links and unlinks on an Incident and the Timeline records it", async ({ page }) => {
  await signIn(page, INCIDENT, "member");
  await addAndRemove(page);
  const timeline = page.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  await expect(timeline.filter({ hasText: "Linked Fix the cart" })).toHaveCount(1);
  await expect(timeline.filter({ hasText: "Removed link https://tracker.example.com/T-7" })).toHaveCount(1);
});

test("an editor links and unlinks on an Issue", async ({ page }) => {
  await signIn(page, ISSUE, "member");
  await addAndRemove(page);
});

test("a viewer reads the links but cannot change them", async ({ page }) => {
  await signIn(page, INCIDENT, "member");
  const links = page.getByRole("region", { name: "External links" });
  await links.getByLabel("Link URL").fill(GITHUB);
  await links.getByRole("button", { name: "Add link" }).click();
  await expect(links.getByRole("link", { name: "acme/shop#42" })).toBeVisible();

  await signIn(page, INCIDENT, "viewer");
  const seen = page.getByRole("region", { name: "External links" });
  await expect(seen.getByRole("link", { name: "acme/shop#42" })).toBeVisible();
  await expect(seen.getByRole("button")).toHaveCount(0);
  await expect(seen.getByLabel("Link URL")).toHaveCount(0);
});
