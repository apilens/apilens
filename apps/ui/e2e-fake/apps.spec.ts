// Apps against the fake identity: `GET /traffic/apps` answers what `/__fake/apps` seeded. The list
// and the cards say the same thing, worst app first, and an app's page leads with its problem.
import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";
import { seedApps } from "./apps-seed";

const IDENTITY = "http://localhost:18080";

const post = (path: string, body: unknown) => fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function signIn(page: Page, next: string) {
  const { code } = (await (await post("/__fake/handoff", { next })).json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next.split("?")[0]);
}

const a11y = async (page: Page) => expect((await new AxeBuilder({ page }).include(".ap").analyze()).violations).toEqual([]);

test.beforeEach(async () => seedApps(IDENTITY));
test.afterAll(async () => {
  await post("/__fake/apps", { apps: [] });
});

test("shows cards by default, worst first, and saves List with the account", async ({ page, browser }) => {
  await signIn(page, "/project/shop/apps");
  await expect(page.getByRole("heading", { level: 1, name: "Apps" })).toBeVisible();
  await expect(page.getByText("4 of 12 apps need attention")).toBeVisible();
  const cards = page.getByRole("list", { name: "Apps" }).getByRole("listitem");
  await expect(cards).toHaveCount(12);
  await expect(cards.nth(0)).toHaveText(/payments\s*Failing/);
  await expect(cards.nth(0).locator(".ap-num--error")).toHaveText("26.0%");
  await expect(cards.nth(1)).toContainText("Silent for 3 h");
  await expect(cards.filter({ hasText: "search-api" }).locator(".ap-num--warn")).toHaveText("2.00 s");
  await a11y(page);

  // Taken before the pick: a second browser of the same account that never saw it.
  const session = await page.context().storageState();
  await page.getByRole("radio", { name: "List" }).click();
  const rows = page.getByRole("table", { name: "Apps" }).locator("tbody tr");
  await expect(rows).toHaveCount(12);
  await expect(rows.nth(0)).toContainText("Failing · 5xx rose from 0.3% to 26.0%");
  await a11y(page);

  const other = await browser.newPage({ storageState: session });
  await other.goto(page.url());
  await expect(other.getByRole("table", { name: "Apps" })).toBeVisible();
  await other.getByRole("radio", { name: "Cards" }).click();
  await expect(other.getByRole("list", { name: "Apps" })).toBeVisible();
  await other.close();
});

test("the header is Explore's: environment beside the title, the time range as a pill, both kept into an app", async ({ page }) => {
  await signIn(page, "/project/shop/apps");
  await page.getByRole("button", { name: /^Edit time range/ }).click();
  await page.getByRole("dialog", { name: "Time range" }).getByText("Last 7 days").click();
  await expect(page).toHaveURL(/apps\?range=7d/);
  await page.getByRole("button", { name: /^Environment:/ }).click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link").first().click();
  await expect(page).toHaveURL(/range=7d&env=/);
  await page.getByRole("link", { name: "payments" }).click();
  await expect(page).toHaveURL(/apps\/payments\?range=7d&env=/);
});

test("the filter panel narrows by state and SDK, and Reset clears it", async ({ page }) => {
  await signIn(page, "/project/shop/apps");
  const filters = page.getByRole("region", { name: "Filters" });
  const cards = page.getByRole("list", { name: "Apps" }).getByRole("listitem");
  await filters.getByRole("link", { name: "Degraded", exact: true }).click();
  await expect(cards).toHaveCount(2);
  await filters.getByRole("link", { name: "Silent", exact: true }).click();
  await expect(cards).toHaveCount(3);
  await expect(page.getByText("3 of 12 apps", { exact: true })).toBeVisible();
  await filters.getByRole("link", { name: "Python SDK", exact: true }).click();
  await expect(cards).toHaveCount(1);
  expect((await new AxeBuilder({ page }).include(".exf").analyze()).violations).toEqual([]);
  await page.getByRole("button", { name: /^Remove filter: State/ }).click();
  await expect(page).not.toHaveURL(/state=/);
  await page.getByRole("link", { name: "Reset", exact: true }).click();
  await expect(cards).toHaveCount(12);
  await page.getByRole("button", { name: "Hide filters" }).click();
  await expect(filters).toBeHidden();
});

test("filters are added by typing or picking in the filter bar, as in Traffic", async ({ page }) => {
  await signIn(page, "/project/shop/apps");
  const input = page.getByRole("combobox", { name: "Filter apps" });
  const cards = page.getByRole("list", { name: "Apps" }).getByRole("listitem");
  await input.click();
  await page.getByRole("option", { name: "State", exact: true }).click();
  await page.getByRole("option", { name: /^Degraded/ }).click();
  await expect(cards).toHaveCount(2);
  await input.fill("p95");
  await input.press("Enter");
  await page.getByRole("combobox", { name: "Value for p95" }).fill("> 1 s");
  await page.keyboard.press("Enter");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("search-api");
  await expect(page.getByRole("list", { name: "Active filters" })).toContainText("p95>1 s");
  await a11y(page);
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(cards).toHaveCount(12);
});

test("a failing app leads with the endpoint behind it and opens its failed requests", async ({ page }) => {
  await signIn(page, "/project/shop/apps");
  await page.getByRole("link", { name: "payments" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "payments" })).toBeVisible();
  const problem = page.getByRole("alert").filter({ hasText: "5xx rose" });
  await expect(problem).toContainText("of the failed requests are POST /charges.");
  const href = await problem.getByRole("link", { name: "View failed requests" }).getAttribute("href");
  expect(decodeURIComponent(href ?? "")).toMatch(/\/explore\?.*5xx/);
  await expect(page.getByRole("table", { name: "Endpoints" }).locator("tbody tr").first()).toContainText("POST /charges");
  // Failures and speed in one chart: the bars, the p95 line over them and both in a bar's tooltip.
  const chart = page.getByRole("region", { name: "Requests and p95 latency over time" });
  await expect(chart.locator("path.exc-line")).toHaveCount(2);
  await chart.getByRole("group", { name: /^Requests over time/ }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(chart.locator(".exc-tip")).toContainText("p95 latency640 ms");
  await a11y(page);
});

test("Traffic's filter panel names the app it is narrowed to, with and without counts", async ({ page }) => {
  await signIn(page, "/project/shop/traffic?range=24h&env=all&app=00000000-0000-4000-8000-000000000010");
  const filters = page.getByRole("region", { name: "Filters" });
  await expect(filters.getByRole("link", { name: /payments/ }).first()).toBeVisible();
  // An app without a request in the window is missing from the counts, but still goes by its name.
  await page.goto("/project/shop/traffic?range=24h&env=staging&app=00000000-0000-4000-8000-000000000010");
  await expect(filters.getByRole("link", { name: /payments/ }).first()).toBeVisible();
  await expect(filters).not.toContainText("00000000");
});

test("a silent app shows only what its last heartbeat said", async ({ page }) => {
  await signIn(page, "/project/shop/apps/email-worker");
  const problem = page.getByRole("alert").filter({ hasText: "No heartbeat" });
  await expect(problem).toContainText("Memory was then at 99% of its limit, 505 MB of 512 MB.");
  await expect(page.getByRole("table", { name: "Last instance" })).toContainText("email-worker-59d7-r8pl");
  await a11y(page);
});

test("a healthy app has no notice; an unknown one is a 404; a failed read says so", async ({ page }) => {
  await signIn(page, "/project/shop/apps/orders-api");
  await expect(page.getByText("Healthy · Node.js SDK 0.4.2")).toBeVisible();
  await expect(page.locator(".ap .ob-notice")).toHaveCount(0);
  expect((await page.goto("/project/shop/apps/nope"))?.status()).toBe(404);
  await post("/__fake/query-down", { project: "shop", down: true });
  await page.goto("/project/shop/apps");
  await expect(page.getByText("We couldn’t load this project’s apps just now.")).toBeVisible();
  await post("/__fake/query-down", { project: "shop", down: false });
});
