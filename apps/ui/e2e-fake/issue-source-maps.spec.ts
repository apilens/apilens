// Debug ID source maps on the Issue page (Incidents v2 ticket 22), against the fake identity: the server
// answers frames it already mapped (source_mapped), and the page shows their original file, line and function.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const MAPPED = "0a1b2c3d-0000-4000-8000-000000000002";

async function release(sections: Record<string, boolean>) {
  await fetch(`${IDENTITY}/__fake/sections`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sections) });
}

async function signIn(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

test.beforeEach(() => release({ errors: true }));
test.afterEach(() => release({}));

test("source-mapped frames render with their original paths", async ({ page }) => {
  await signIn(page, `/project/shop/errors/${MAPPED}`);
  const samples = page.getByRole("region", { name: "Sample events" }).getByRole("region", { name: "Event" });
  await expect(samples).toContainText("src/orders.ts:3 in loadOrder");
  await expect(samples).toContainText("src/orders.ts:9 in handler");
  await expect(samples).not.toContainText("orders.min.js");
});

test("a frame whose source map was not uploaded says so and links to the setup", async ({ page }) => {
  await signIn(page, "/project/shop/errors/0a1b2c3d-0000-4000-8000-000000000004");
  const samples = page.getByRole("region", { name: "Sample events" }).getByRole("region", { name: "Event" });
  await expect(samples).toContainText("/app/dist/orders.min.js:1");
  await expect(samples.getByText("Source map not uploaded")).toBeVisible();
  await expect(samples.getByRole("link", { name: "Set up source maps" })).toHaveAttribute("href", "/project/shop/settings/sdk");
});
