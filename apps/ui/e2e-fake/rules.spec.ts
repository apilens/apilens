// Alert rules (Incidents ticket 05) against the fake identity (e2e-fake/fake-identity.ts), which
// plays the alerts API: the rules list, the editor with its preview on a request, a resource and an
// AI metric, role gating, and the links between an Incident and its rule. `/__fake/sections`
// plays the Incidents release switch.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const SHOP_APP = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string, role?: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next, ...(role ? { role } : {}) }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next);
}

const bucket = (i: number) => new Date(Date.UTC(2026, 10, 16, i)).toISOString();
// Four buckets whose error rate is 2%, 4%, 1% and 4%: a 3% threshold would have breached twice.
const POINTS = [0, 1, 2, 3].map((i) => ({ ts: bucket(i), requests: [3000, 3400, 2600, 3400][i], client_errors: [60, 100, 26, 100][i], server_errors: [0, 36, 0, 36][i], p95_ms: [380, 420, 610, 300][i] }));

const preview = (page: Page) => page.getByRole("region", { name: "Preview" });
const form = (page: Page) => page.getByRole("form", { name: "New alert rule" });

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true, notification_channels: true });
  const traffic = { summary: { requests: 12400, successful: 12000, client_errors: 310, server_errors: 62 }, points: POINTS, endpoints: [] };
  await post("/__fake/apps", { apps: [{ id: SHOP_APP, slug: "shop", name: "Shop", resources: "node", traffic }] });
  await post("/__fake/ai", {
    project: "shop",
    overview: { totals: { calls: 10, cost_nusd: 4_000_000_000, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 }, errors: 2, ttft_p95_ms: 1500 },
  });
});

test.afterEach(async () => {
  await post("/__fake/sections", {});
  await post("/__fake/apps", { apps: [] });
  await post("/__fake/ai", { project: "shop" });
});

test("an admin creates rules on a request, a resource and an AI metric, each with a preview", async ({ page }) => {
  await signIn(page, "/project/shop/incidents/rules/new");

  // A request metric: the error rate against the last 24 hours of traffic.
  await expect(form(page).getByLabel("Name")).toHaveValue("Error rate (4xx + 5xx) > 5.0% over 5 min");
  await expect(preview(page).getByRole("status")).toHaveText("Would not have breached in the last 24 hours.");
  await form(page).getByLabel("Threshold").fill("3");
  await expect(preview(page).getByRole("status")).toHaveText("Would have breached 2 times in the last 24 hours.");
  await form(page).getByLabel("Name").fill("Checkout error rate");
  await form(page).getByRole("button", { name: "Create rule" }).click();
  await page.waitForURL("**/shop/incidents/rules");

  // A resource metric: the event-loop delay of the app's Node.js processes.
  await page.getByRole("link", { name: "New rule" }).click();
  await page.waitForURL("**/shop/incidents/rules/new");
  await form(page).getByLabel("Metric").selectOption({ label: "Event-loop delay p99" });
  await expect(form(page).getByLabel("Threshold")).toHaveValue("200");
  await expect(preview(page).getByRole("status")).toHaveText("Would not have breached in the last 24 hours.");
  await form(page).getByLabel("Threshold").fill("5");
  await expect(preview(page).getByRole("status")).toHaveText(/^Would have breached (once|\d+ times) in the last 24 hours\.$/);
  await form(page).getByLabel("Name").fill("Event loop");
  await form(page).getByRole("button", { name: "Create rule" }).click();
  await page.waitForURL("**/shop/incidents/rules");

  // An AI metric: the error rate of the app's LLM calls, hour by hour.
  await page.getByRole("link", { name: "New rule" }).click();
  await page.waitForURL("**/shop/incidents/rules/new");
  await form(page).getByLabel("Metric").selectOption({ label: "AI error rate" });
  await expect(preview(page).getByRole("status")).toHaveText("Would have breached once in the last 24 hours.");
  await form(page).getByLabel("Threshold").fill("50");
  await expect(preview(page).getByRole("status")).toHaveText("Would not have breached in the last 24 hours.");
  await form(page).getByLabel("Name").fill("LLM errors");
  await form(page).getByRole("button", { name: "Create rule" }).click();
  await page.waitForURL("**/shop/incidents/rules");

  const rows = page.getByRole("table", { name: "Alert rules" }).locator("tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: "Checkout error rate" })).toContainText("Error rate (4xx + 5xx) > 3.0% over 5 min");
  await expect(rows.filter({ hasText: "Event loop" })).toContainText("Event-loop delay p99 > 5 ms over 5 min");
  await expect(rows.filter({ hasText: "LLM errors" })).toContainText("AI error rate > 50.0% over 5 min");
});

test("an admin edits, disables and deletes a rule; all 23 metrics are on offer", async ({ page }) => {
  await signIn(page, "/project/shop/incidents/rules/new");
  await expect(form(page).getByLabel("Metric").locator("option")).toHaveCount(23);
  await form(page).getByLabel("Name").fill("Slow checkout");
  await form(page).getByLabel("Metric").selectOption({ label: "p95 response time" });
  await form(page).getByLabel("Threshold").fill("800");
  await form(page).getByRole("button", { name: "Create rule" }).click();
  await page.waitForURL("**/shop/incidents/rules");

  const row = page.getByRole("table", { name: "Alert rules" }).locator("tbody tr").first();
  await row.getByRole("link", { name: "Slow checkout" }).click();
  const edit = page.getByRole("form", { name: "Edit Slow checkout" });
  await expect(preview(page).getByRole("status")).toContainText("Would");
  await edit.getByLabel("Threshold").fill("1000");
  await edit.getByLabel(/^Enabled/).uncheck();
  await edit.getByRole("button", { name: "Save rule" }).click();
  await expect(edit.locator(".os-status")).toHaveText("Saved Slow checkout.");

  await page.goto("/project/shop/incidents/rules");
  await expect(row).toContainText("p95 response time > 1 s over 5 min");
  await expect(row).toContainText("Disabled");

  await row.getByRole("link", { name: "Slow checkout" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete rule" }).click();
  await page.waitForURL("**/shop/incidents/rules");
  await expect(page.getByRole("status").filter({ hasText: "No alert rules yet." })).toBeVisible();
});

test("an Incident links to its rule, and the rule lists its recent Incidents with links", async ({ page }) => {
  await post("/__fake/alerts", { rule: { name: "Checkout errors", metric: "error_rate" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout errors", value: 0.07, minutes_ago: 90 } });
  await post("/__fake/alerts", { resolve: "Checkout errors" });
  await post("/__fake/alerts", { trigger: { rule: "Checkout errors", value: 0.09, minutes_ago: 5 } });

  await signIn(page, "/project/shop/incidents/2");
  await page.getByRole("link", { name: "Checkout errors", exact: true }).click();
  await page.waitForURL(/\/shop\/incidents\/rules\/[0-9a-f-]+$/);
  await expect(page.getByRole("form", { name: "Edit Checkout errors" })).toBeVisible();

  const incidents = page.getByRole("list", { name: "Recent incidents" });
  await expect(incidents.getByRole("listitem")).toHaveCount(2);
  await expect(incidents.getByRole("listitem").first()).toContainText("INC-2");
  await expect(incidents.getByRole("listitem").first()).toContainText("Open");
  await incidents.getByRole("link", { name: /INC-1/ }).click();
  await page.waitForURL("**/shop/incidents/1");
  await expect(page.getByRole("link", { name: "Checkout errors", exact: true })).toBeVisible();
});

for (const role of ["member", "viewer"]) {
  test(`a ${role} sees rules read-only`, async ({ page }) => {
    await post("/__fake/alerts", { rule: { name: "Checkout errors", metric: "error_rate" } });
    await signIn(page, "/project/shop/incidents/rules", role);
    await expect(page.getByText("You can see these rules but not change them.")).toBeVisible();
    await expect(page.getByRole("link", { name: "New rule" })).toHaveCount(0);
    await page.getByRole("link", { name: "Checkout errors" }).click();
    const edit = page.getByRole("form", { name: "Edit Checkout errors" });
    await expect(edit.getByLabel("Name")).toBeDisabled();
    await expect(edit.getByLabel("Threshold")).toBeDisabled();
    await expect(edit.getByRole("button", { name: "Save rule" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await page.goto("/project/shop/incidents/rules/new");
    await expect(form(page).getByRole("button", { name: "Create rule" })).toHaveCount(0);
  });
}

test("the Incidents section is Coming soon until it is released", async ({ page }) => {
  await post("/__fake/sections", {});
  await signIn(page, "/project/shop/incidents/rules");
  await expect(page.getByRole("table", { name: "Alert rules" })).toHaveCount(0);
  await expect(page.getByText("Coming soon")).toBeVisible();
});
