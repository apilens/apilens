// Incidents (ticket 03) against the fake identity: an alert rule's breach opens an Incident, the
// list shows it open first, and its page shows the Alert, the link to the rule and the Timeline,
// which gains "Alert resolved" and "Incident resolved" when the alert recovers. The section stays
// Coming soon while the install has not released it. `/__fake/alerts` plays the evaluator.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next);
}

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
});

test.afterEach(() => post("/__fake/sections", {}));

test("the list opens an incident's page with its alert and Timeline", async ({ page }) => {
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
  await signIn(page, "/project/shop/incidents");

  const list = page.getByRole("table", { name: "Incidents" });
  const row = list.getByRole("row").filter({ hasText: "INC-1" });
  await expect(row).toContainText("Checkout 5xx on");
  await expect(row).toContainText("Open");
  await row.getByRole("link", { name: /Checkout 5xx on/ }).click();

  await page.waitForURL((url) => url.pathname === "/project/shop/incidents/1");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Checkout 5xx on");
  await expect(page.getByRole("table", { name: "Alerts" }).getByRole("link", { name: "Checkout 5xx" })).toHaveAttribute("href", /\/project\/shop\/incidents\/rules\/[0-9a-f-]+$/);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline.getByRole("listitem")).toHaveText([/Incident opened/, /Alert joined: Checkout 5xx/]);

  await post("/__fake/alerts", { resolve: "Checkout 5xx" });
  await page.reload();
  await expect(timeline.getByRole("listitem")).toHaveText([/Incident opened/, /Alert joined: Checkout 5xx/, /Alert resolved: Checkout 5xx/, /Incident resolved/]);
});

test("open incidents come first, then the newest", async ({ page }) => {
  await post("/__fake/alerts", { rule: { name: "Slow checkout", metric: "p95" } });
  await post("/__fake/alerts", { rule: { name: "Login errors", metric: "errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Slow checkout", value: 900, minutes_ago: 90 } });
  await post("/__fake/alerts", { resolve: "Slow checkout" });
  await post("/__fake/alerts", { trigger: { rule: "Login errors", value: 5, minutes_ago: 60 } });
  await signIn(page, "/project/shop/incidents");
  const rows = page.getByRole("table", { name: "Incidents" }).getByRole("row");
  await expect(rows.nth(1)).toContainText("INC-2");
  await expect(rows.nth(2)).toContainText("INC-1");
  await expect(rows.nth(2)).toContainText("Resolved");
});

test("an incident number the project does not have is a 404", async ({ page }) => {
  await signIn(page, "/project/shop/incidents");
  const res = await page.goto("/project/shop/incidents/99");
  expect(res?.status()).toBe(404);
});

test("with the Incidents switch off the section stays Coming soon", async ({ page }) => {
  await post("/__fake/sections", {});
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12 } });
  await signIn(page, "/project/shop/incidents");
  await expect(page.getByText("Coming soon")).toBeVisible();
  await expect(page.getByRole("table", { name: "Incidents" })).toHaveCount(0);
  const res = await page.goto("/project/shop/incidents/1");
  expect(res?.status()).toBe(404);
});
