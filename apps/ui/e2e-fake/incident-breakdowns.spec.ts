// Incident Breakdowns (ticket 21) against the fake identity: each dimension is a table ranked by how
// over-represented a value is among the failures, a value out of proportion is tagged, evenly spread
// failures tag nothing, and a response message offers server-caused to people who can respond.
// `/__fake/alerts {breakdowns}` seeds what the refresh job caches.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next, ...extra }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

const value = (label: string, failureShare: number, trafficShare: number, extra: Record<string, unknown> = {}) => ({
  value: label,
  label,
  failures: Math.round(failureShare * 100),
  failure_share: failureShare,
  traffic_share: trafficShare,
  lift: failureShare / trafficShare,
  highlighted: failureShare / trafficShare >= 2,
  ...extra,
});

const concentrated = {
  dimensions: [
    { dimension: "release", values: [value("v2.1", 0.9, 0.1), value("v2.0", 0.1, 0.9)] },
    { dimension: "consumer", values: [value("Acme Corp", 0.5, 0.1), value("Globex", 0.5, 0.1)] },
    {
      dimension: "message",
      values: [value("Insufficient disk space", 1, 0.2, { app_id: "0a1b2c3d-0000-4000-8000-000000000001", fingerprint: "aaaaaaaaaaaaaaaa", status_code: 412, server_caused: "suggested" })],
    },
  ],
};

const spread = { dimensions: [{ dimension: "release", values: [value("v1", 0.2, 0.2), value("v2", 0.2, 0.2), value("v3", 0.2, 0.2), value("v4", 0.2, 0.2), value("v5", 0.2, 0.2)] }] };

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("a release out of proportion to its traffic is tagged and comes first", async ({ page }) => {
  await post("/__fake/alerts", { breakdowns: { rule: "Checkout 5xx", value: concentrated } });
  await signIn(page, "/project/shop/incidents/1");

  const release = page.getByRole("table", { name: "Release breakdown" });
  await expect(release.getByRole("row")).toHaveCount(3);
  await expect(release.getByRole("row").nth(1)).toContainText("v2.1");
  await expect(release.getByRole("row").nth(1)).toContainText("Over-represented");
  await expect(release.getByRole("row").nth(1)).toContainText("90%");
  await expect(release.getByRole("row").nth(1)).toContainText("10%");
  await expect(release.getByRole("row").nth(2)).not.toContainText("Over-represented");
  await expect(page.getByRole("table", { name: "Consumer breakdown" }).getByRole("row").nth(1)).toContainText("Acme Corp");
});

test("evenly spread failures tag nothing", async ({ page }) => {
  await post("/__fake/alerts", { breakdowns: { rule: "Checkout 5xx", value: spread } });
  await signIn(page, "/project/shop/incidents/1");
  await expect(page.getByRole("table", { name: "Release breakdown" }).getByRole("row")).toHaveCount(6);
  await expect(page.getByText("Over-represented")).toHaveCount(0);
});

test("an Incident whose Breakdowns are not computed yet says so", async ({ page }) => {
  await signIn(page, "/project/shop/incidents/1");
  await expect(page.getByRole("heading", { name: "Breakdowns" })).toBeVisible();
  await expect(page.getByText(/Breakdowns appear a few minutes after the incident opens/)).toBeVisible();
});

test("a person who can respond marks a response message server-caused", async ({ page }) => {
  await post("/__fake/alerts", { breakdowns: { rule: "Checkout 5xx", value: concentrated } });
  await signIn(page, "/project/shop/incidents/1");
  const message = page.getByRole("table", { name: "Response message breakdown" });
  await expect(message).toContainText("Server-caused (suggested)");
  await page.getByRole("button", { name: "Confirm server-caused: Insufficient disk space" }).click();
  await expect(message).not.toContainText("suggested");
  await expect(message).toContainText("Server-caused");
  await expect(page.getByRole("button", { name: /Confirm server-caused/ })).toHaveCount(0);
});

test("viewers see the message without the choice", async ({ page }) => {
  await post("/__fake/alerts", { breakdowns: { rule: "Checkout 5xx", value: concentrated } });
  await signIn(page, "/project/shop/incidents/1", { role: "viewer" });
  await expect(page.getByRole("table", { name: "Response message breakdown" })).toContainText("Insufficient disk space");
  await expect(page.getByRole("button", { name: /server-caused/i })).toHaveCount(0);
});
