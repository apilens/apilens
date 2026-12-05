// Ingest-trouble holdback (ticket 18) against the fake identity: while APILens's own ingest is
// degraded the Incidents page says so, and the notice clears once it recovers. The fake plays the
// API's `ingest_degraded` flag via `/__fake/alerts`.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = `http://localhost:${process.env.FAKE_IDENTITY_PORT ?? 18080}`;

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

test("the Incidents page shows the ingest degraded notice only while it lasts", async ({ page }) => {
  await signIn(page, "/project/shop/incidents");
  await expect(page.getByRole("heading", { name: "Unresolved", level: 1 })).toBeVisible();
  await expect(page.getByText("APILens ingest degraded")).toHaveCount(0);

  await post("/__fake/alerts", { ingest_degraded: true });
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "APILens ingest degraded" })).toContainText("traffic drop and uptime alerts are held back");

  await post("/__fake/alerts", { ingest_degraded: false });
  await page.reload();
  await expect(page.getByText("APILens ingest degraded")).toHaveCount(0);
});
