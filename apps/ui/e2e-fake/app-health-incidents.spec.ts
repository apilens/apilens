// App health follows open Incidents (ticket 32) against the fake identity: an app with an open High
// Incident is Failing on the Apps overview and its own page, with a link to its open Incidents, and
// reads the 5xx share alone while the Incidents section is switched off.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = `http://localhost:${process.env.FAKE_IDENTITY_PORT ?? 18080}`;
const CHECKOUT = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

const checkout = {
  id: CHECKOUT,
  slug: "checkout-api",
  name: "Checkout API",
  status: { status: "reporting", last_seen_at: new Date().toISOString(), sdks: [] },
  traffic: {
    summary: { requests: 100_000, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 38, p95_ms: 120, p99_ms: 300, requests_per_minute: 70 },
    points: [],
  },
};

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/apps", { apps: [checkout], rejections: [] });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Disk full", metric: "server_errors", app_id: CHECKOUT } });
  await post("/__fake/alerts", { trigger: { rule: "Disk full", value: 1, severity: "high" } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("an app with an open High Incident is Failing, with a link to its Incidents", async ({ page }) => {
  await signIn(page, "/project/shop/apps");
  const row = page.getByRole("row").filter({ hasText: "Checkout API" });
  await expect(row).toContainText("Failing");
  await row.getByRole("link", { name: "Open Incidents" }).click();
  await page.waitForURL((url) => url.pathname === "/project/shop/incidents" && url.searchParams.get("app") === CHECKOUT);
  await expect(page.getByRole("table", { name: "Incidents" })).toContainText("Disk full");

  await page.goto("/project/shop/apps/checkout-api");
  await expect(page.getByRole("definition").filter({ hasText: "Failing" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open Incidents" })).toHaveAttribute("href", `/project/shop/incidents?app=${CHECKOUT}`);
});

test("a resolved Incident leaves the app Healthy", async ({ page }) => {
  await post("/__fake/alerts", { resolve: "Disk full" });
  await signIn(page, "/project/shop/apps");
  const row = page.getByRole("row").filter({ hasText: "Checkout API" });
  await expect(row).toContainText("Healthy");
  await expect(row.getByRole("link", { name: "Open Incidents" })).toHaveCount(0);
});

test("with the Incidents section switched off health reads the 5xx share alone", async ({ page }) => {
  await post("/__fake/sections", {});
  await signIn(page, "/project/shop/apps");
  const row = page.getByRole("row").filter({ hasText: "Checkout API" });
  await expect(row).toContainText("Healthy");
  await expect(row.getByRole("link", { name: "Open Incidents" })).toHaveCount(0);
  await page.goto("/project/shop/apps/checkout-api");
  await expect(page.getByRole("definition").filter({ hasText: "Healthy" })).toBeVisible();
});
