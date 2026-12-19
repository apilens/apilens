// Project settings → Log policy against the fake identity (e2e-fake/fake-identity.ts), which serves
// shop's apps and `GET|PUT /apps/{id}/log-policy` (403 on PUT without `capture.manage`).
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const LOG_POLICY = "/project/shop/settings/log-policy";
const ADMIN = ["project.read", "project.update", "capture.manage"];

async function signIn(page: Page, capabilities: string[] = ADMIN) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: LOG_POLICY, capabilities }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === LOG_POLICY);
}

const card = (page: Page) => page.locator("form").filter({ has: page.getByRole("heading", { name: "Log policy", exact: true }) });

test.beforeEach(async () => {
  await fetch(`${IDENTITY}/__fake/apps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apps: [] }) });
});

test("an admin sets a minimum level and never sees one above ERROR", async ({ page }) => {
  await signIn(page);
  const level = card(page).getByRole("combobox", { name: /Minimum level/ });
  await expect(card(page)).toContainText("Never changed: the app stores every line.");
  await expect(level).toHaveValue("");
  await expect(level.locator("option")).toHaveText(["Store every line", "TRACE and above", "DEBUG and above", "INFO and above", "WARNING and above", "ERROR and above"]);
  await expect(card(page).getByRole("button", { name: "Save" })).toBeDisabled();

  await level.selectOption("WARNING");
  await card(page).getByRole("button", { name: "Save" }).click();
  await expect(card(page).getByRole("status")).toContainText("Saved. Ingest applies it");
  await page.reload();
  await expect(level).toHaveValue("WARNING");
  await expect(card(page)).toContainText("by you");
});

test("an admin lists, adds and removes drop rules", async ({ page }) => {
  await signIn(page);
  const form = card(page);
  await expect(form).toContainText("No drop rules.");

  await form.getByLabel("Rule kind").selectOption("logger");
  await form.getByLabel("Rule pattern").fill("urllib3");
  await form.getByRole("button", { name: "Add rule" }).click();
  await form.getByLabel("Rule kind").selectOption("message_glob");
  await form.getByLabel("Rule pattern").fill("health check *");
  await form.getByRole("button", { name: "Add rule" }).click();
  await form.getByRole("button", { name: "Add rule" }).click();
  await expect(form.getByRole("alert")).toContainText("Enter what to drop.");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByRole("status")).toContainText("Saved.");

  await page.reload();
  await expect(form.getByRole("listitem")).toHaveText([/Logger\s*urllib3/, /Message glob\s*health check \*/]);
  await form.getByRole("button", { name: "Remove Logger rule urllib3" }).click();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByRole("status")).toContainText("Saved.");
  await page.reload();
  await expect(form.getByRole("listitem")).toHaveCount(1);
});

test("a member without capture.manage sees the policy read-only", async ({ page }) => {
  await signIn(page, ["project.read"]);
  await expect(card(page).getByRole("combobox", { name: /Minimum level/ })).toBeDisabled();
  await expect(card(page).getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "Add rule" })).toHaveCount(0);
});

test("a rule proposed from a log is prefilled and saved only once confirmed", async ({ page }) => {
  await signIn(page);
  const form = card(page);
  await page.goto(`${LOG_POLICY}?app=api&drop=${encodeURIComponent('cache miss: "user 42"')}`);
  await expect(page.getByRole("status").filter({ hasText: "Proposed from a log" })).toContainText("Nothing is dropped until you add the rule and save");
  await expect(form.getByLabel("Rule kind")).toHaveValue("message_exact");
  await expect(form.getByLabel("Rule pattern")).toHaveValue('cache miss: "user 42"');
  await expect(form).toContainText("No drop rules.");

  await page.reload();
  await expect(form).toContainText("No drop rules.");

  await form.getByRole("button", { name: "Add rule" }).click();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByRole("status")).toContainText("Saved.");
  await page.reload();
  await expect(form.getByRole("listitem")).toHaveText([/Exact message\s*cache miss: "user 42"/]);
});

test("a proposal is not offered to a member without capture.manage", async ({ page }) => {
  await signIn(page, ["project.read"]);
  await page.goto(`${LOG_POLICY}?drop=cache%20miss`);
  await expect(page.getByText("Proposed from a log")).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "Add rule" })).toHaveCount(0);
});
