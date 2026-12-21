// Working an Incident without leaving it against the fake identity: the list rows carry the failure
// count, its trend and the cause line; a person mutes an Incident's notifications until it gets worse.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const LIST = "/project/shop/incidents";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string, role?: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next, ...(role ? { role } : {}) }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next);
}

const impact = {
  consumers: [{ id: "acme", name: "Acme Corp", group: "", requests: 420, failures: 400, first_at: "2026-12-01T09:14:00Z", last_at: "2026-12-01T10:02:00Z" }],
  anonymous: { requests: 300, failures: 200, share: 0.33 },
  endpoints: [{ method: "POST", path: "/orders", requests: 500, failures: 420, failing_share: 0.84, p95_ms: 1250 }],
  peak_failing_share: 0.42,
  failures: 1234,
  failure_trend: [0, 2, 5, 40, 300, 600, 250, 37],
};

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { rule: { name: "Login errors", metric: "errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
  await post("/__fake/alerts", { trigger: { rule: "Login errors", value: 5, minutes_ago: 10 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("a list row shows its failures, trend and cause", async ({ page }) => {
  await post("/__fake/alerts", { impact: { rule: "Checkout 5xx", value: impact } });
  await post("/__fake/alerts", { cause: "Checkout 5xx" });
  await signIn(page, LIST);
  const list = page.getByRole("table", { name: "Incidents" });
  const row = list.getByRole("row").filter({ hasText: "INC-1" });
  await expect(row).toContainText("1,234");
  await expect(row).toContainText("42% at peak");
  await expect(row.getByRole("img", { name: "Failures since INC-1 began" })).toBeVisible();
  await expect(row).toContainText("412 Insufficient disk space");

  const bare = list.getByRole("row").filter({ hasText: "INC-2" });
  await expect(bare).not.toContainText("at peak");
  await expect(bare.getByRole("img")).toHaveCount(0);
});

test("an editor mutes an incident until it gets worse and unmutes it", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  const respond = page.getByRole("region", { name: "Respond" });
  const timeline = page.getByRole("list", { name: "Timeline" });

  await respond.getByRole("button", { name: "Mute until it gets worse" }).click();
  await expect(respond.getByText("Muted until it gets worse")).toBeVisible();
  await expect(respond.getByRole("button", { name: "Mute until it gets worse" })).toHaveCount(0);
  await expect(timeline.getByRole("listitem").first()).toContainText("Muted until it gets worse");
  await expect(timeline.getByRole("listitem").first()).toContainText("Fake User");

  await page.goto(LIST);
  const list = page.getByRole("table", { name: "Incidents" });
  await expect(list.getByRole("row").filter({ hasText: "INC-1" })).toContainText("Quiet");
  await expect(list.getByRole("row").filter({ hasText: "INC-2" })).not.toContainText("Quiet");

  await page.goto(`${LIST}/1`);
  await respond.getByRole("button", { name: "Unmute" }).click();
  await expect(respond.getByText("Muted until it gets worse")).toHaveCount(0);
  await expect(respond.getByRole("button", { name: "Mute until it gets worse" })).toBeVisible();
  await expect(timeline.getByRole("listitem").first()).toContainText("Unmuted");
});

test("a rise in severity ends the mute", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  const respond = page.getByRole("region", { name: "Respond" });
  await respond.getByRole("button", { name: "Mute until it gets worse" }).click();
  await expect(respond.getByText("Muted until it gets worse")).toBeVisible();

  await post("/__fake/alerts", { raise_severity: { rule: "Checkout 5xx", severity: "high" } });
  await page.goto(`${LIST}/1`);
  await expect(respond.getByText("Muted until it gets worse")).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Timeline" }).getByRole("listitem").first()).toContainText("Unmuted: severity rose to High");

  await page.goto(LIST);
  await expect(page.getByRole("table", { name: "Incidents" }).getByRole("row").filter({ hasText: "INC-1" })).not.toContainText("Quiet");
});

test("a viewer sees that an incident is muted but cannot change it", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  const respond = page.getByRole("region", { name: "Respond" });
  await respond.getByRole("button", { name: "Mute until it gets worse" }).click();
  await expect(respond.getByText("Muted until it gets worse")).toBeVisible();

  await signIn(page, `${LIST}/1`, "viewer");
  await expect(page.locator(".inc-bar").getByText("Muted until it gets worse")).toBeVisible();
  await expect(page.getByRole("button", { name: /Mute until it gets worse|Unmute/ })).toHaveCount(0);
});

test("the mute holds through a resolution and a person reopening ends it", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  const respond = page.getByRole("region", { name: "Respond" });
  await respond.getByRole("button", { name: "Mute until it gets worse" }).click();
  await expect(respond.getByText("Muted until it gets worse")).toBeVisible();

  await respond.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(respond.getByRole("button", { name: "Reopen" })).toBeVisible();
  await expect(respond.getByText("Muted until it gets worse")).toBeVisible();

  await respond.getByRole("button", { name: "Reopen" }).click();
  await expect(respond.getByRole("button", { name: "Mute until it gets worse" })).toBeVisible();
  await expect(respond.getByText("Muted until it gets worse")).toHaveCount(0);
});
