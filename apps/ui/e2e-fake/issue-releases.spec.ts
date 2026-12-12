// An Issue's first-seen and regressed-in Releases (Incidents v2 ticket 04) on the Issue page,
// against the fake identity: shown next to first seen and last seen when present, hidden when absent.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const REGRESSED = "0a1b2c3d-0000-4000-8000-000000000002";
const FIRST_SEEN_ONLY = "0a1b2c3d-0000-4000-8000-000000000001";
const NO_RELEASE = "0a1b2c3d-0000-4000-8000-000000000003";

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

test("a regressed Issue shows the Release it first appeared in and the one it came back in", async ({ page }) => {
  await signIn(page, `/project/shop/errors/${REGRESSED}`);
  const seen = page.getByRole("region", { name: "Seen" });
  await expect(seen.getByText("First seen release")).toBeVisible();
  await expect(seen.locator("div", { has: page.getByText("First seen release") }).locator("dd")).toHaveText("v4");
  await expect(seen.locator("div", { has: page.getByText("Regressed in") }).locator("dd")).toHaveText("v6");
});

test("an Issue that has not regressed shows only its first-seen Release", async ({ page }) => {
  await signIn(page, `/project/shop/errors/${FIRST_SEEN_ONLY}`);
  const seen = page.getByRole("region", { name: "Seen" });
  await expect(seen.locator("div", { has: page.getByText("First seen release") }).locator("dd")).toHaveText("v4");
  await expect(seen.getByText("Regressed in")).toHaveCount(0);
});

test("an Issue from an app with no Release shows neither", async ({ page }) => {
  await signIn(page, `/project/shop/errors/${NO_RELEASE}`);
  const seen = page.getByRole("region", { name: "Seen" });
  await expect(seen.getByText("First seen", { exact: true })).toBeVisible();
  await expect(seen.getByText("First seen release")).toHaveCount(0);
  await expect(seen.getByText("Regressed in")).toHaveCount(0);
});
