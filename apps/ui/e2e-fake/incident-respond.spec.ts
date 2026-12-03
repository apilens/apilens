// Responding to an Incident (ticket 09) against the fake identity: an Editor acknowledges, assigns,
// comments, edits the title, resolves while the Alert still fires and reopens; each action lands in
// the Timeline naming the person. Viewers see the Incident but no controls.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const PATH = "/project/shop/incidents/1";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, role: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next: PATH, role }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === PATH);
}

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("an editor works an incident and the Timeline names them", async ({ page }) => {
  await signIn(page, "member");
  const timeline = page.getByRole("list", { name: "Timeline" });
  const respond = page.getByRole("region", { name: "Respond" });

  await respond.getByRole("button", { name: "Acknowledge" }).click();
  await expect(timeline.getByRole("listitem").last()).toContainText("Incident acknowledged");
  await expect(timeline.getByRole("listitem").last()).toContainText("Fake User");
  await expect(respond.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);

  const picker = respond.getByLabel("Assignee");
  await expect(picker.getByRole("option")).toHaveText(["Unassigned", "Ada Admin", "Grace Hopper"]);
  await picker.selectOption({ label: "Grace Hopper" });
  await expect(timeline.getByRole("listitem").last()).toContainText("Assigned to Grace Hopper");
  await expect(page.getByRole("definition").filter({ hasText: "Grace Hopper" })).toBeVisible();

  await respond.getByRole("textbox", { name: "Comment" }).fill("rolling back the deploy");
  await respond.getByRole("button", { name: "Add comment" }).click();
  await expect(timeline.getByRole("listitem").last()).toContainText("rolling back the deploy");
  await expect(respond.getByRole("textbox", { name: "Comment" })).toHaveValue("");

  await respond.getByRole("button", { name: "Edit title" }).click();
  await respond.getByRole("textbox", { name: "Title" }).fill("Checkout is down");
  await respond.getByRole("button", { name: "Save title" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Checkout is down");

  await respond.getByRole("button", { name: "Resolve" }).click();
  await expect(timeline.getByRole("listitem").last()).toContainText("Incident resolved with 1 alert still firing");
  await expect(respond.getByRole("button", { name: "Reopen" })).toBeVisible();

  await respond.getByRole("button", { name: "Reopen" }).click();
  await expect(timeline.getByRole("listitem").last()).toContainText("Incident reopened");
  await expect(respond.getByRole("button", { name: "Resolve" })).toBeVisible();
});

test("a person sets the Severity and the list sorts by Severity after state", async ({ page }) => {
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 9, minutes_ago: 5 } });
  await signIn(page, "member");
  const respond = page.getByRole("region", { name: "Respond" });
  const timeline = page.getByRole("list", { name: "Timeline" });

  await respond.getByLabel("Severity").selectOption({ label: "Critical" });
  await expect(timeline.getByRole("listitem").last()).toContainText("Severity set from Medium to Critical");
  await expect(timeline.getByRole("listitem").last()).toContainText("Fake User");
  await expect(page.getByRole("definition").filter({ hasText: "Critical" })).toBeVisible();

  await page.goto("/project/shop/incidents");
  const rows = page.getByRole("row");
  await expect(rows.nth(1)).toContainText("INC-1");
  await expect(rows.nth(1)).toContainText("Critical");
  await expect(rows.nth(2)).toContainText("INC-2");

  await page.goto(PATH);
  await respond.getByLabel("Severity").selectOption({ label: "Low" });
  await expect(timeline.getByRole("listitem").last()).toContainText("Severity set from Critical to Low");
  await page.goto("/project/shop/incidents");
  await expect(page.getByRole("row").nth(1)).toContainText("INC-2");
});

test("a viewer reads the incident and sees no action controls", async ({ page }) => {
  await signIn(page, "viewer");
  await expect(page.getByRole("list", { name: "Timeline" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Respond" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Acknowledge|Resolve|Reopen|Edit title|Add comment/ })).toHaveCount(0);
  await expect(page.getByLabel("Assignee")).toHaveCount(0);
  await expect(page.getByLabel("Severity")).toHaveCount(0);
});
