// Error-response Issues on the Errors page (Incidents ticket 13) against the fake identity: the source
// filter, the server-caused badge on a suggested 4xx Issue, confirm and reject for editors (a rejected
// Issue leaves the default list), and no actions for viewers.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";

async function release(sections: Record<string, boolean>) {
  await fetch(`${IDENTITY}/__fake/sections`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sections) });
}

async function signIn(page: Page, next: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next, ...extra }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

test.beforeEach(() => release({ errors: true }));
test.afterEach(() => release({}));

const ISSUE = "412 Insufficient disk space";

test("the source filter lists error responses with their status, badge and example", async ({ page }) => {
  await signIn(page, "/project/shop/errors");
  await page.getByRole("navigation", { name: "Source" }).getByRole("link", { name: "Error responses" }).click();
  const rows = page.getByRole("table", { name: "Issues" }).getByRole("row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText(ISSUE);
  await expect(rows.nth(1)).toContainText("Server-caused (suggested)");
  await expect(rows.nth(1)).toContainText("Example: Insufficient disk space");
});

test("confirming a suggested Issue sticks and rejecting removes it from the list", async ({ page }) => {
  await signIn(page, "/project/shop/errors?source=response");
  const table = page.getByRole("table", { name: "Issues" });
  await page.getByRole("button", { name: `Confirm server-caused ${ISSUE}` }).click();
  await expect(table.getByRole("row").nth(1)).toContainText("Server-caused");
  await expect(table.getByRole("row").nth(1)).not.toContainText("suggested");
  await expect(page.getByRole("button", { name: `Confirm server-caused ${ISSUE}` })).toHaveCount(0);

  await page.getByRole("button", { name: `Reject server-caused ${ISSUE}` }).click();
  await expect(page.getByRole("table", { name: "Issues" })).toHaveCount(0); // ignored: hidden from the default list
  await page.getByRole("navigation", { name: "Status" }).getByRole("link", { name: "Ignored", exact: true }).click();
  await expect(table.getByRole("row").nth(1)).toContainText("Client error");
});

test("viewers see the badge without the choice", async ({ page }) => {
  await signIn(page, "/project/shop/errors?source=response", { role: "viewer" });
  await expect(page.getByRole("table", { name: "Issues" })).toContainText("Server-caused (suggested)");
  await expect(page.getByRole("button", { name: /server-caused/i })).toHaveCount(0);
});
