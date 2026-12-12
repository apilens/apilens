// The Issue page renders the server's frames (ADR 0021, Incidents v2 ticket 03) against the fake
// identity: in-app frames highlighted, the chain of exceptions, and raw text when an event has no frames.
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

const ISSUE = "/project/shop/errors/0a1b2c3d-0000-4000-8000-000000000001";

test("the Issue page shows the server's frames, in-app ones highlighted", async ({ page }) => {
  await release({ errors: true });
  await signIn(page, ISSUE);
  const exception = page.locator("#isd-exception");

  const raised = exception.locator(".inc-exc").first();
  await expect(raised).toContainText("KeyError");
  const inApp = raised.locator("li.is-app");
  await expect(inApp).toHaveCount(1);
  await expect(inApp).toContainText("/app/orders.py:42 in load");
  await expect(inApp).toContainText("In app");
  await expect(inApp).toContainText("raise KeyError(order_id)");
  await expect(raised.locator("li:not(.is-app)")).toHaveCount(0); // the library frame hides until asked for
  await raised.getByRole("button", { name: "Show all 2 frames" }).click();
  await expect(raised.locator("li:not(.is-app)")).toContainText("site-packages/db.py:7 in fetch");
});

test("chained exceptions are separate blocks", async ({ page }) => {
  await release({ errors: true });
  await signIn(page, ISSUE);
  const blocks = page.locator("#isd-exception .inc-exc");
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(0)).toContainText("Raised");
  await expect(blocks.nth(1)).toContainText("Caused by");
  await expect(blocks.nth(1)).toContainText("LookupError");
  await expect(blocks.nth(1)).toContainText("/app/db_client.py:9 in query");
});

test("an event without frames shows its raw text", async ({ page }) => {
  await release({ errors: true });
  await signIn(page, ISSUE);
  await page.getByRole("button", { name: "Oldest" }).click();
  const exception = page.locator("#isd-exception");
  await expect(exception.locator(".inc-exc")).toHaveCount(0);
  await expect(exception.locator("pre")).toContainText("goroutine 1 [running]:");
});
