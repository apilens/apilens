// Notification channels (project settings) against the fake identity (e2e-fake/fake-identity.ts),
// which plays the alerts API: channels are only stored, configs are never returned, and a test send
// is answered by the fake (a webhook whose URL says "gone" is refused with HTTP 410). No message is
// sent by any test here. `/__fake/sections` plays the Notification channels switch.
import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const PATH = "/project/shop/settings/alerts";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, role?: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: PATH, ...(role ? { role } : {}) }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === PATH);
}

async function addChannel(page: Page, name: string, type: string, fields: Record<string, string>) {
  const form = page.getByRole("form", { name: "Add a channel" });
  await form.getByLabel("Type").selectOption({ label: type });
  await form.getByLabel("Name").fill(name);
  for (const [label, value] of Object.entries(fields)) await form.getByLabel(label).fill(value);
  await form.getByRole("button", { name: "Add channel" }).click();
  await expect(form.getByRole("status")).toHaveText(`Added ${name}.`);
}

const channels = (page: Page) => page.getByRole("list", { name: "Notification channels" });
const row = (page: Page, name: string) => channels(page).getByRole("listitem").filter({ hasText: name });

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { notification_channels: true });
});

test.afterEach(async () => {
  await post("/__fake/sections", {});
});

test("an admin creates one channel of each kind, tests, edits and deletes", async ({ page }) => {
  await signIn(page);
  await expect(page.locator("header.ph").getByRole("heading", { level: 2, name: "Notification channels" })).toBeVisible();

  await addChannel(page, "On-call", "Email", { "Email addresses": "oncall@example.com" });
  await addChannel(page, "#ops", "Slack", { "Incoming webhook URL": "https://hooks.slack.com/services/T0/B0/ok" });
  await addChannel(page, "Platform", "Microsoft Teams", { "Incoming webhook URL": "https://example.webhook.office.com/webhookb2/ok" });
  await addChannel(page, "Old hook", "Webhook", { URL: "https://hooks.example.com/gone", "Signing secret": "0123456789abcdef" });
  await expect(channels(page).getByRole("listitem")).toHaveCount(4);
  // A config is write-only: it is never shown again.
  await expect(page.getByText("oncall@example.com")).toHaveCount(0);

  // The test result is the delivery outcome: accepted, or what the channel refused with.
  await row(page, "On-call").getByRole("button", { name: "Send test to On-call" }).click();
  await expect(row(page, "On-call").getByRole("status")).toHaveText("Test notification queued for sending.");
  await row(page, "#ops").getByRole("button", { name: "Send test to #ops" }).click();
  await expect(row(page, "#ops").getByRole("status")).toHaveText("Test notification sent.");
  await row(page, "Old hook").getByRole("button", { name: "Send test to Old hook" }).click();
  await expect(row(page, "Old hook").getByRole("status")).toHaveText("The channel didn’t accept the test notification (HTTP 410). Check its settings.");

  // Edit: the type is fixed, blank config fields keep the saved config.
  await row(page, "Platform").getByRole("button", { name: "Edit Platform" }).click();
  const edit = page.getByRole("form", { name: "Edit Platform" });
  await expect(edit.getByLabel("Type")).toBeDisabled();
  await edit.getByLabel("Name").fill("Platform team");
  await edit.getByRole("button", { name: "Save channel" }).click();
  await expect(row(page, "Platform team").getByRole("status")).toHaveText("Saved Platform team.");

  const a11y = await new AxeBuilder({ page }).include("main").analyze();
  expect(a11y.violations).toEqual([]);

  // Delete asks first.
  await row(page, "Old hook").getByRole("button", { name: "Delete Old hook" }).click();
  await row(page, "Old hook").getByRole("button", { name: "Cancel" }).click();
  await expect(channels(page).getByRole("listitem")).toHaveCount(4);
  await row(page, "Old hook").getByRole("button", { name: "Delete Old hook" }).click();
  await row(page, "Old hook").getByRole("button", { name: "Delete channel" }).click();
  await expect(channels(page).getByRole("listitem")).toHaveCount(3);
  await expect(row(page, "Old hook")).toHaveCount(0);
});

test("an invalid channel is refused before it is sent", async ({ page }) => {
  await signIn(page);
  const form = page.getByRole("form", { name: "Add a channel" });
  await form.getByLabel("Name").fill("Bad");
  await form.getByRole("button", { name: "Add channel" }).click();
  await expect(form.getByText("Enter at least one email address.")).toBeVisible();
  await expect(channels(page)).toHaveCount(0);
});

for (const role of ["member", "viewer"]) {
  test(`a ${role} sees the channels read-only`, async ({ page }) => {
    await signIn(page);
    await addChannel(page, "On-call", "Email", { "Email addresses": "oncall@example.com" });
    await page.context().clearCookies();
    await signIn(page, role);
    await expect(channels(page).getByRole("listitem")).toHaveCount(1);
    await expect(row(page, "On-call")).toContainText("Email");
    await expect(page.getByText("You can see these channels but not change them.")).toBeVisible();
    await expect(page.getByRole("form", { name: "Add a channel" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Send test|Edit|Delete/ })).toHaveCount(0);
  });
}

test("the console never says Alert channels", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Notification channels" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Project settings" }).getByRole("link", { name: "Notification channels" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/alert channels?/i);
});

test("with the switch off it says Coming soon", async ({ page }) => {
  await post("/__fake/sections", {});
  await signIn(page);
  await expect(page.getByText("Coming soon")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Notification channels" })).toBeVisible();
  await expect(page.getByRole("form", { name: "Add a channel" })).toHaveCount(0);
});
