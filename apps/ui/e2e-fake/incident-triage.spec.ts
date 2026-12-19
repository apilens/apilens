// The Incidents list as a triage queue against the fake identity: rows picked with their boxes are
// acknowledged together, j and k move the selection and the preview beside the list follows it,
// and a viewer gets no boxes or actions. On the Incident page a breakdown value opens its requests
// in Explore over the Incident's window.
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

const value = (label: string, failure_share: number, traffic_share: number) => ({ value: label, label, failures: Math.round(failure_share * 100), failure_share, traffic_share, lift: failure_share / traffic_share, highlighted: false });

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

test("an editor acknowledges two incidents at once", async ({ page }) => {
  await signIn(page, LIST);
  const list = page.getByRole("table", { name: "Incidents" });
  await list.getByRole("checkbox", { name: "Select INC-1" }).check();
  await list.getByRole("checkbox", { name: "Select INC-2" }).check();
  const bulk = page.getByRole("region", { name: "Selected incidents" });
  await expect(bulk).toContainText("2 incidents selected");
  await bulk.getByRole("button", { name: "Acknowledge" }).click();

  await expect(bulk).toHaveCount(0);
  for (const ref of ["INC-1", "INC-2"]) await expect(list.getByRole("row").filter({ hasText: ref })).toContainText("Acknowledged");
});

test("j and k move the selection and the preview follows it", async ({ page }) => {
  await signIn(page, LIST);
  const preview = page.getByRole("complementary", { name: "Selected incident" });
  const first = await preview.getByRole("heading", { level: 2 }).textContent();
  await page.keyboard.press("j");
  await expect(preview.getByRole("heading", { level: 2 })).not.toHaveText(first ?? "");
  await page.keyboard.press("k");
  await expect(preview.getByRole("heading", { level: 2 })).toHaveText(first ?? "");
  await expect(preview.getByRole("button", { name: "Acknowledge" })).toBeVisible();
});

test("a viewer sees the queue without boxes or actions", async ({ page }) => {
  await signIn(page, LIST, "viewer");
  const list = page.getByRole("table", { name: "Incidents" });
  await expect(list.getByRole("row").filter({ hasText: "INC-1" })).toBeVisible();
  await expect(list.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Acknowledge|Resolve|Ack/ })).toHaveCount(0);
});

test("a breakdown value opens its requests in Explore over the incident's window", async ({ page }) => {
  await post("/__fake/alerts", { breakdowns: { rule: "Checkout 5xx", value: { computed: true, dimensions: [{ dimension: "endpoint", values: [value("POST /orders", 0.7, 0.2), value("GET /cart", 0.3, 0.8)] }] } } });
  await signIn(page, `${LIST}/1`);
  const link = page.getByRole("link", { name: "POST /orders" });
  const href = new URL((await link.getAttribute("href")) ?? "", "http://x");
  expect(href.pathname).toBe("/project/shop/explore");
  expect([href.searchParams.get("method"), href.searchParams.get("path")]).toEqual(["POST", "/orders"]);
  expect(href.searchParams.get("from")).not.toBeNull();
});
