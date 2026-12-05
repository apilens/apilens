// Issues on the Errors page (Incidents ticket 11) against the fake identity (e2e-fake/fake-identity.ts),
// which answers two fixed Issues of shop: the list shows each with its app, environments and
// consumers, an Issue opens its detail with sample events and their stack traces, and with the
// Errors switch off the page says "Coming soon".
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";

async function release(sections: Record<string, boolean>) {
  await fetch(`${IDENTITY}/__fake/sections`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sections) });
}

async function signIn(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

test.afterEach(() => release({}));

test("with the Errors switch off the page says Coming soon", async ({ page }) => {
  await release({});
  await signIn(page, "/project/shop/errors");
  await expect(page.getByText("Coming soon")).toBeVisible();
  await expect(page.getByRole("table", { name: "Issues" })).toHaveCount(0);
});

test("the list opens an Issue with its sample events", async ({ page }) => {
  await release({ errors: true });
  await signIn(page, "/project/shop/errors");

  const table = page.getByRole("table", { name: "Issues" });
  const rows = table.getByRole("row");
  await expect(rows).toHaveCount(3); // header + two Issues
  const first = rows.nth(1);
  await expect(first).toContainText("KeyError: order not found");
  await expect(first).toContainText("/app/orders.py:load");
  await expect(first).toContainText("storefront");
  await expect(first).toContainText("production 9 · staging 3");
  await expect(first.getByRole("cell").nth(4)).toHaveText("3");

  await first.getByRole("link", { name: "KeyError: order not found" }).click();
  await expect(page).toHaveURL(/\/project\/shop\/errors\/0a1b2c3d-0000-4000-8000-000000000001/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("KeyError: order not found");
  await expect(page.getByRole("region", { name: "Environments" }).getByRole("row")).toHaveCount(3);
  const samples = page.getByRole("region", { name: "Sample events" }).getByRole("article");
  await expect(samples).toHaveCount(2);
  await expect(samples.first()).toContainText("KeyError: order 7 not found");
  await expect(samples.first()).toContainText("GET /orders/{id}");
  await expect(samples.first()).toContainText('File "/app/orders.py", line 42, in load');

  await page.getByRole("link", { name: "All issues" }).click();
  await expect(table).toBeVisible();
});
