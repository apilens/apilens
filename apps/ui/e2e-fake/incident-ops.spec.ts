// Working an Incident without leaving it against the fake identity: the list rows carry the failure
// count, its trend and the cause line; a person asks an Incident to resolve itself when the next
// deploy lands (and withdraws or sees it resolve) and mutes its notifications until it gets worse.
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

test("an editor asks an incident to resolve when the next deploy lands, then cancels", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  const respond = page.getByRole("region", { name: "Respond" });
  const timeline = page.getByRole("list", { name: "Timeline" });

  await respond.getByRole("button", { name: "Resolve when the next deploy lands" }).click();
  await expect(respond.getByText("Resolves on the next deploy")).toBeVisible();
  await expect(respond.getByRole("button", { name: "Resolve when the next deploy lands" })).toHaveCount(0);
  await expect(timeline.getByRole("listitem").first()).toContainText("Set to resolve when the next deploy lands");
  await expect(timeline.getByRole("listitem").first()).toContainText("Fake User");

  await respond.getByRole("button", { name: "Cancel" }).click();
  await expect(respond.getByText("Resolves on the next deploy")).toHaveCount(0);
  await expect(respond.getByRole("button", { name: "Resolve when the next deploy lands" })).toBeVisible();
  await expect(timeline.getByRole("listitem").first()).toContainText("No longer set to resolve on the next deploy");
});

test("the list preview shows the pending deploy resolve, and the deploy resolves it", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  await page.getByRole("region", { name: "Respond" }).getByRole("button", { name: "Resolve when the next deploy lands" }).click();
  await expect(page.getByText("Resolves on the next deploy")).toBeVisible();

  await page.goto(LIST);
  const preview = page.getByRole("complementary", { name: "Selected incident" });
  await page.getByRole("table", { name: "Incidents" }).getByRole("row").filter({ hasText: "INC-1" }).click();
  await expect(preview).toContainText("INC-1");
  await expect(preview).toContainText("Resolves on the next deploy");
  await expect(page.getByRole("table", { name: "Incidents" }).getByRole("row").filter({ hasText: "INC-2" })).not.toContainText("Resolves on the next deploy");

  await post("/__fake/alerts", { deploy: { rule: "Checkout 5xx", release: "v2.31.1", commit: "abc123" } });
  await page.goto(`${LIST}/1`);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline.getByRole("listitem").first()).toContainText("Resolved: v2.31.1 deployed");
  await expect(timeline.getByRole("listitem").first()).toContainText("APILens");
  const respond = page.getByRole("region", { name: "Respond" });
  await expect(respond.getByRole("button", { name: "Reopen" })).toBeVisible();
  await expect(respond.getByText("Resolves on the next deploy")).toHaveCount(0);
});

test("a viewer sees that a deploy will resolve it but has no controls", async ({ page }) => {
  await signIn(page, `${LIST}/1`, "member");
  await page.getByRole("region", { name: "Respond" }).getByRole("button", { name: "Resolve when the next deploy lands" }).click();
  await expect(page.getByText("Resolves on the next deploy")).toBeVisible();

  await signIn(page, `${LIST}/1`, "viewer");
  await expect(page.getByText("Resolves on the next deploy")).toBeVisible();
  await expect(page.getByRole("button", { name: /Resolve when the next deploy lands|Cancel/ })).toHaveCount(0);
});
