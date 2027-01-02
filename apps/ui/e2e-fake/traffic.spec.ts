// Traffic (#592, laid out as Explore since #1052) against the fake identity (e2e-fake/fake-identity.ts),
// which plays the query role: `GET /traffic/summary`, `/traffic/timeseries` and `/traffic/endpoints`
// answer what `/__fake/traffic` seeded, per environment; `/__fake/query-down` makes them answer 503.
// No email is sent by any test here.
import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const PAGE = "/project/shop/traffic";
const SHOP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const BILLING = "8a2d3b4c-5e6f-4a71-9bac-1d2e3f4a5b6c";

const bucket = (i: number) => new Date(Date.UTC(2026, 10, 5, 10, 0) + i * 15 * 60_000).toISOString();

const SUMMARY = {
  from: "",
  to: "",
  requests: 12_400,
  client_errors: 310,
  server_errors: 62,
  error_rate: 0.03,
  p50_ms: 38.2,
  p95_ms: 412.6,
  p99_ms: 1240,
  requests_per_minute: 8.61,
  current_per_minute: 12,
  apdex: 0.912,
};

const POINTS = [
  { ts: bucket(0), requests: 3000, client_errors: 60, server_errors: 0, p95_ms: 380 },
  { ts: bucket(1), requests: 3400, client_errors: 100, server_errors: 12, p95_ms: 420 },
  { ts: bucket(2), requests: 2600, client_errors: 50, server_errors: 40, p95_ms: 610 },
  { ts: bucket(3), requests: 3400, client_errors: 100, server_errors: 10, p95_ms: 300 },
];

const ENDPOINTS = [
  { method: "GET", path: "/orders/{id}", requests: 8200, client_errors: 290, server_errors: 2, error_rate: 0.035, p50_ms: 31, p95_ms: 220.4, apdex: 0.97 },
  { method: "POST", path: "/charge", requests: 4200, client_errors: 20, server_errors: 60, error_rate: 0.019, p50_ms: 410, p95_ms: 1820, apdex: 0.61 },
];

const PRODUCTION = {
  summary: { ...SUMMARY, requests: 9000, client_errors: 90, server_errors: 9, p95_ms: 388, apdex: 0.95 },
  points: POINTS.slice(0, 2),
  endpoints: ENDPOINTS.slice(0, 1).map((e) => ({ ...e, requests: 9000 })),
};

async function seed(envs: Record<string, unknown> = { "": { summary: SUMMARY, points: POINTS, endpoints: ENDPOINTS }, production: PRODUCTION }) {
  const res = await fetch(`${IDENTITY}/__fake/traffic`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "shop", envs }),
  });
  expect(res.status).toBe(204);
}

async function queryDown(down: boolean) {
  await fetch(`${IDENTITY}/__fake/query-down`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "shop", down }),
  });
}

async function seedApps(apps: { id: string; slug: string; name: string; traffic?: unknown }[]) {
  await fetch(`${IDENTITY}/__fake/apps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apps }) });
}

/**
 * `url` reading all environments unless it names one: a URL without `env` reads the project's
 * production environment (#993), and these specs seed and check the all-environments numbers.
 */
function allEnvs(url: string): string {
  const u = new URL(url, "http://x");
  if (!u.searchParams.has("env")) u.searchParams.set("env", "all");
  return `${u.pathname}${u.search}`;
}

async function signIn(page: Page, next = PAGE) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: allEnvs(next) }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

const endpointsTable = (page: Page) => page.getByRole("table", { name: "Endpoints" });
const chart = (page: Page) => page.locator("main").getByRole("region", { name: "Requests over time" }).last();
const live = (page: Page) => page.getByRole("toolbar", { name: "Traffic actions" }).getByRole("button", { name: "Live" });
const range = (page: Page) => page.getByRole("group", { name: "Page filters" }).getByRole("button", { name: /^Time range/ });
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
async function pickRange(page: Page, name: string) {
  await range(page).click();
  await page.getByRole("dialog", { name: "Time range" }).getByRole("radio", { name }).click();
}
/** Opens the ⋯ menu of a row's field (Method, Endpoint or App); `row` is its index or its path. */
async function fieldMenu(page: Page, row: number | string, field: "Method" | "Endpoint" | "App") {
  const rows = endpointsTable(page).locator("tbody tr");
  const tr = typeof row === "number" ? rows.nth(row) : rows.filter({ has: page.locator("code", { hasText: new RegExp(`^${row.replace(/[{}]/g, "\\$&")}$`) }) });
  await tr.hover();
  await tr.getByRole("button", { name: `Actions for ${field}` }).click();
  const menu = page.getByRole("menu", { name: `Actions for ${field}` });
  await expect(menu).toBeVisible();
  return menu;
}
/** Serious and critical axe findings in the page, but the known one: the Live button shows "Paused" and is still named "Live". */
async function seriousA11y(page: Page, scope = "main"): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page }).include(scope).analyze();
  return violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)
    .filter((b) => b !== "label-content-name-mismatch: .exr-live");
}

test.use({ viewport: { width: 1440, height: 900 } });

test.afterEach(async () => {
  await seedApps([]);
  await queryDown(false);
  // Other specs read shop's traffic from the requests the fake edge stored.
  await seed({});
});

test("shows the chart with its totals line and the endpoints table", async ({ page }) => {
  await seed();
  await signIn(page);
  await expect(page.getByRole("heading", { level: 1, name: /^Traffic/ })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Traffic" })).toHaveAttribute("aria-current", "page");

  // The totals line over the bars, Explore's: requests, the 5xx share, p95.
  await expect(chart(page)).toContainText("12,400 requests");
  await expect(chart(page)).toContainText("0.5% errors");
  await expect(chart(page)).toContainText("413 ms p95");
  await expect(chart(page).getByRole("group", { name: /^Requests over time: 12,400 requests/ })).toBeVisible();
  // One stack per bucket, 4xx and 5xx in their own colours.
  const plot = chart(page).locator(".exc-plot");
  const fills = await plot.locator("rect[class]").evaluateAll((all) => [...new Set(all.map((r) => `${r.getAttribute("class")} ${getComputedStyle(r).fill}`))]);
  expect(new Set(fills.map((f) => f.split(" ").pop())).size).toBeGreaterThanOrEqual(3);

  await expect(endpointsTable(page).getByRole("columnheader")).toHaveText(["Method", "Endpoint", "Requests", "4xx", "5xx", "p95", "Apdex"]);
  const rows = endpointsTable(page).locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole("cell")).toHaveText(["GET", "/orders/{id}", "8,200", "290 (3.5%)", "2 (<0.1%)", "220 ms", "0.97"]);
  await expect(rows.nth(1).getByRole("cell")).toHaveText(["POST", "/charge", "4,200", "20 (0.5%)", "60 (1.4%)", "1.82 s", "0.61"]);

  expect(await seriousA11y(page)).toEqual([]);
});

test("the totals line and the table follow the environment", async ({ page }) => {
  const previous = { from: "", to: "", requests: 10_000, client_errors: 100, server_errors: 26, error_rate: 0.0126, p50_ms: 40, p95_ms: 344, p99_ms: 1000, apdex: 0.95 };
  await seed({ "": { summary: { ...SUMMARY, previous }, points: POINTS, endpoints: ENDPOINTS }, production: PRODUCTION });
  await signIn(page);
  await expect(chart(page)).toContainText("12,400 requests");
  await page.goto(`${PAGE}?env=production`);
  await expect(chart(page)).toContainText("9,000 requests");
  await expect(chart(page)).toContainText("388 ms p95");
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(1);
});

test("labels the time axis in the display time zone, and a picked window filters the page", async ({ page }) => {
  await seed();
  await signIn(page);
  // Four 15-minute buckets from 10:00 UTC.
  const ticks = await chart(page).locator(".exc-tick").allTextContents();
  expect(ticks.length).toBeGreaterThanOrEqual(2);
  expect(ticks[0]).toBe("10:00");
  await expect(chart(page).getByRole("group", { name: /UTC$/ })).toBeVisible();

  // The last two bars, by keyboard: they become the page's window, in the URL.
  await chart(page).getByRole("group", { name: /^Requests over time:/ }).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Enter");
  const item = page.getByRole("menuitem", { name: /selected range/ });
  await expect(item).toBeFocused();
  await page.keyboard.press("Space");
  await expect.poll(() => param(page, "from")).toBe(bucket(2).replace(".000Z", "Z"));
  expect(param(page, "to")).toBe(new Date(Date.parse(bucket(3)) + 15 * 60_000).toISOString().replace(".000Z", "Z"));
  await expect(range(page)).toHaveAccessibleName(/^Time range: /);
  await expect(live(page)).toHaveAttribute("aria-pressed", "false");
});

test("draws the chart before JavaScript runs", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await seed();
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: PAGE }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.goto(allEnvs(PAGE));
  await expect(page.locator(".exc-plot rect[class]").first()).toBeAttached();
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(2);
  await context.close();
});

test("opens an endpoint's requests in Explore from its row, keeping the scope", async ({ page }) => {
  await seed();
  await signIn(page, `${PAGE}?range=7d`);
  const link = endpointsTable(page).getByRole("link", { name: "/charge" });
  const href = new URL((await link.getAttribute("href")) ?? "", "http://x");
  expect(href.pathname).toBe("/project/shop/explore");
  expect(Object.fromEntries(href.searchParams)).toMatchObject({ range: "7d", method: "POST", path: "/charge" });
  // The error counts and p95 open only those requests.
  const row = endpointsTable(page).locator("tbody tr").nth(1);
  expect(new URL((await row.getByRole("link", { name: /5xx responses in Explore/ }).getAttribute("href")) ?? "", "http://x").searchParams.get("status")).toBe("5xx");
  expect(new URL((await row.getByRole("link", { name: /requests at p95 or slower/ }).getAttribute("href")) ?? "", "http://x").searchParams.get("latency_min")).toBe("1820");
  await link.click();
  await page.waitForURL((url) => url.pathname === "/project/shop/explore");
  await expect(page.getByRole("list", { name: "Active filters" })).toContainText("/charge");
});

test("filters by range and environment, kept in the URL", async ({ page }) => {
  await seed();
  await signIn(page);
  await expect(range(page)).toHaveAccessibleName("Time range: Last 24 hours");
  await pickRange(page, "Last 1 hour");
  await page.waitForURL((u) => u.searchParams.get("range") === "1h");
  await expect(chart(page).getByRole("group", { name: /^Requests over time:/ })).toBeVisible();

  const env = page.getByRole("button", { name: "Environment: All environments" });
  await env.click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: /^production/ }).click();
  await page.waitForURL((u) => u.searchParams.get("range") === "1h" && u.searchParams.get("env") === "production");
  await expect(page.getByRole("button", { name: "Environment: production" })).toBeVisible();
  await expect(chart(page)).toContainText("9,000 requests");
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(1);
  // The endpoint link keeps the range and environment.
  const href = new URL((await endpointsTable(page).getByRole("link", { name: "/orders/{id}" }).getAttribute("href")) ?? "", "http://x");
  expect(Object.fromEntries(href.searchParams)).toMatchObject({ range: "1h", env: "production" });
});

test("without a range or environment in the URL: the range covering the first data, production, then the last choice (#993)", async ({ page }) => {
  const ingested = (last_at: string | null) =>
    fetch(`${IDENTITY}/__fake/ingested`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "shop", last_at }) });
  await seed();
  // A project whose first request arrived 30 minutes ago reads the last hour, in production.
  await ingested(new Date(Date.now() - 30 * 60_000).toISOString());
  try {
    const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next: PAGE }) });
    const { code } = (await res.json()) as { code: string };
    await page.goto(`/auth/callback?code=${code}`);
    await page.waitForURL((url) => url.pathname === PAGE);
    await expect(range(page)).toHaveAccessibleName(/^Time range: Last (1 hour|60 minutes)$/);
    await expect(page.getByRole("button", { name: "Environment: production" })).toBeVisible();
    await expect(chart(page)).toContainText("9,000 requests");

    // Three days of data: the last 7 days.
    await ingested(new Date(Date.now() - 3 * 86_400_000).toISOString());
    await page.goto(PAGE);
    await expect(range(page)).toHaveAccessibleName("Time range: Last 7 days");

    // The last environment chosen is remembered for the project, "All environments" too.
    await page.getByRole("button", { name: "Environment: production" }).click();
    await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: "Show all" }).click();
    await page.waitForURL((url) => url.searchParams.get("env") === "all");
    await page.goto(PAGE);
    await page.waitForURL((url) => url.searchParams.get("env") === "all");
    await expect(chart(page)).toContainText("12,400 requests");
  } finally {
    await ingested(null);
  }
});

test("the range and environment travel with the rail (#992)", async ({ page }) => {
  await seed();
  await signIn(page, "/project/shop/traffic?range=7d&env=production");
  await expect(range(page)).toHaveAccessibleName("Time range: Last 7 days");
  const views = page.getByRole("navigation", { name: "Pages" });
  await expect(views.getByRole("link", { name: "Explore" })).toHaveAttribute("href", "/project/shop/explore?range=7d&env=production");
  await expect(views.getByRole("link", { name: "Project settings" })).toHaveAttribute("href", "/project/shop/settings?range=7d&env=production");

  await views.getByRole("link", { name: "Explore" }).click();
  await page.waitForURL((url) => url.pathname === "/project/shop/explore");
  await expect(page.getByRole("group", { name: "Page filters" }).getByRole("button", { name: /^Time range/ })).toHaveAccessibleName("Time range: Last 7 days");
  await expect(page.getByRole("button", { name: /^Environment: production/ })).toBeVisible();
});

test("pages the endpoints table in the URL, starting again at page 1 when the scope changes", async ({ page }) => {
  const many = Array.from({ length: 30 }, (_, i) => ({ ...ENDPOINTS[0], path: `/items/${String(i).padStart(2, "0")}`, requests: 1000 - i }));
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: many }, production: { ...PRODUCTION, endpoints: many.slice(0, 3) } });
  await signIn(page);
  const pages = page.getByRole("navigation", { name: "Endpoints pages" });
  await expect(pages).toContainText(/Showing 1[–-]25 of 30/);
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(25);
  await pages.getByRole("link", { name: /Next/ }).click();
  await page.waitForURL(/page=2/);
  await expect(pages).toContainText(/Showing 26[–-]30 of 30/);
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(5);
  await expect(endpointsTable(page).getByRole("link", { name: "/items/29" })).toBeVisible();
  // A page past the end shows the last page.
  await page.goto(allEnvs(`${PAGE}?page=9`));
  await expect(pages).toContainText(/Showing 26[–-]30 of 30/);
  // A narrower scope drops the page; one page of rows has no controls.
  await page.getByRole("button", { name: "Environment: All environments" }).click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: /^production/ }).click();
  await page.waitForURL((url) => url.searchParams.get("env") === "production" && !url.searchParams.has("page"));
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(3);
  await expect(pages).toHaveCount(0);
});

test("sorts the endpoints table by any column, in the URL, with aria-sort (#1001)", async ({ page }) => {
  const many = [
    ...ENDPOINTS,
    { method: "GET", path: "/users", requests: 600, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 12, p95_ms: 90, apdex: 0.99 },
    { method: "GET", path: "/health", requests: 0, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 0, p95_ms: 0, apdex: null },
  ];
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: many } });
  await signIn(page, `${PAGE}?range=6h`);
  const table = endpointsTable(page);
  const paths = () => table.locator("tbody .tr-ep code");
  const header = (name: string) => table.getByRole("columnheader", { name, exact: true });

  // Busiest first by default, as the API lists them.
  await expect(header("Requests")).toHaveAttribute("aria-sort", "descending");
  await expect(header("p95")).not.toHaveAttribute("aria-sort", /./);
  await expect(paths()).toHaveText(["/orders/{id}", "/charge", "/users", "/health"]);

  // A column sorts largest first, then the other way; the scope stays in the URL.
  await header("p95").getByRole("link").click();
  await page.waitForURL((url) => url.searchParams.get("sort") === "p95" && url.searchParams.get("dir") === "desc" && url.searchParams.get("range") === "6h");
  await expect(header("p95")).toHaveAttribute("aria-sort", "descending");
  await expect(header("Requests")).not.toHaveAttribute("aria-sort", /./);
  await expect(paths()).toHaveText(["/charge", "/orders/{id}", "/users", "/health"]);
  await header("p95").getByRole("link").click();
  await page.waitForURL((url) => url.searchParams.get("dir") === "asc");
  await expect(header("p95")).toHaveAttribute("aria-sort", "ascending");
  await expect(paths()).toHaveText(["/health", "/users", "/orders/{id}", "/charge"]);

  // Apdex sorts worst first; endpoints without a score go last.
  await header("Apdex").getByRole("link").click();
  await page.waitForURL((url) => url.searchParams.get("sort") === "apdex");
  await expect(header("Apdex")).toHaveAttribute("aria-sort", "ascending");
  await expect(paths()).toHaveText(["/charge", "/orders/{id}", "/users", "/health"]);

  // Endpoint sorts A to Z; a sorted link survives a reload.
  await header("Endpoint").getByRole("link").click();
  await page.waitForURL((url) => url.searchParams.get("sort") === "endpoint");
  await page.reload();
  await expect(header("Endpoint")).toHaveAttribute("aria-sort", "ascending");
  await expect(paths()).toHaveText(["/charge", "/health", "/orders/{id}", "/users"]);

  const a11y = await new AxeBuilder({ page }).include("table.tr-table").analyze();
  expect(a11y.violations).toEqual([]);
});

test("sorts before paging and starts again at page 1 (#1001)", async ({ page }) => {
  const many = Array.from({ length: 30 }, (_, i) => ({ ...ENDPOINTS[0], path: `/items/${String(i).padStart(2, "0")}`, requests: 1000 - i, p95_ms: 10 + i }));
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: many } });
  await signIn(page, `${PAGE}?page=2`);
  await endpointsTable(page).getByRole("columnheader", { name: "p95", exact: true }).getByRole("link").click();
  await page.waitForURL((url) => url.searchParams.get("sort") === "p95" && !url.searchParams.has("page"));
  // The slowest of all 30 heads page 1, not the slowest of the first 25.
  await expect(endpointsTable(page).locator("tbody .tr-ep code").first()).toHaveText("/items/29");
});

test("lists routes declared without traffic as ordinary rows with zero counts (#1003)", async ({ page }) => {
  const declared = (method: string, path: string) => ({ method, path, requests: 0, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 0, p95_ms: 0, apdex: null, discovered_only: true });
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: [...ENDPOINTS, declared("GET", "/health"), declared("DELETE", "/orders/{id}")] } });
  await signIn(page);
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(4);
  const health = endpointsTable(page).locator("tbody tr", { hasText: "/health" });
  await expect(health.locator('[data-col="requests"]')).toHaveText("0");
  await expect(page.getByText("Declared routes without traffic")).toHaveCount(0);
});

test("keeps the filter bar's method and endpoint in the URL with the scope, and clears them (#1003)", async ({ page }) => {
  const declared = { method: "GET", path: "/orders/export", requests: 0, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 0, p95_ms: 0, apdex: null, discovered_only: true };
  const many = [...ENDPOINTS, { method: "GET", path: "/users", requests: 600, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 12, p95_ms: 90, apdex: 0.99 }, declared];
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: many } });
  await signIn(page, `${PAGE}?range=6h&sort=p95&dir=desc&method=POST&path=%2Fcharge`);
  const chips = page.getByRole("list", { name: "Active filters" });
  await expect(chips.getByRole("button", { name: "Change filter: Method = POST" })).toBeVisible();
  await expect(chips.getByRole("button", { name: "Change filter: Endpoint = /charge" })).toBeVisible();
  // The fake answers every endpoint; the page reads the filter from its URL, as the API does.
  await chips.getByRole("button", { name: "Remove filter: Endpoint is /charge" }).click();
  await page.waitForURL((url) => !url.searchParams.has("path") && url.searchParams.get("method") === "POST" && url.searchParams.get("range") === "6h");
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await page.waitForURL((url) => !url.searchParams.has("method") && url.searchParams.get("range") === "6h" && url.searchParams.get("env") === "all");
  await expect(chips).toHaveCount(0);
  // The declared routes are rows of the table too; the chip links leave the sort out, so it is the busiest first again.
  await expect(endpointsTable(page).locator("tbody .tr-ep code")).toHaveText(["/orders/{id}", "/charge", "/users", "/orders/export"]);
  expect(await seriousA11y(page, "table.tr-table")).toEqual([]);
});

test("stays live with a pause", async ({ page }) => {
  await seed();
  await signIn(page);
  await expect(live(page)).toHaveAttribute("aria-pressed", "true");
  await expect(live(page)).toHaveText("Live");
  await live(page).click();
  await expect(live(page)).toHaveAttribute("aria-pressed", "false");
  await expect(live(page)).toHaveText("Paused");
  await live(page).click();
  await expect(live(page)).toHaveAttribute("aria-pressed", "true");
  await expect(live(page)).toHaveText("Live");
});

test("says so when there is no traffic in the scope", async ({ page }) => {
  await seed({ "": { summary: { ...SUMMARY, requests: 0, client_errors: 0, server_errors: 0, apdex: null }, points: [], endpoints: [] } });
  await signIn(page, `${PAGE}?range=6h`);
  await expect(page.getByRole("status").filter({ hasText: "No requests in the last 6 hours." })).toBeVisible();
  await expect(endpointsTable(page)).toHaveCount(0);
});

test("says so when the query API cannot answer, with a way to try again", async ({ page }) => {
  await seed();
  await queryDown(true);
  await signIn(page);
  const alert = page.getByRole("alert").filter({ hasText: "We couldn’t load traffic just now." });
  await expect(alert).toBeVisible();
  await queryDown(false);
  await alert.getByRole("link", { name: "Try again" }).click();
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(2);
});

test("stacks at phone width without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seed();
  await signIn(page);
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(2);
  const overflow = await page.locator(".app-main").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // The chart's time axis keeps its labels inside it.
  const plot = await chart(page).boundingBox();
  expect(await chart(page).locator(".exc-tick").count()).toBeGreaterThanOrEqual(2);
  for (const t of await chart(page).locator(".exc-tick").all()) {
    const b = await t.boundingBox();
    expect(b && plot && b.x >= plot.x - 1 && b.x + b.width <= plot.x + plot.width + 1).toBe(true);
  }
});

// A row's field menus (Figma 5.1 Explore field menu, T10) ---------------------------------------

test("a row's Method, Endpoint and App menus filter the page", async ({ page }) => {
  await seedApps([
    { id: SHOP, slug: "shop", name: "Shop" },
    { id: BILLING, slug: "billing", name: "Billing" },
  ]);
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: [{ ...ENDPOINTS[0], app_id: SHOP }, { ...ENDPOINTS[1], app_id: BILLING }] } });
  await signIn(page);
  let menu = await fieldMenu(page, 1, "Method");
  await expect(menu.getByRole("menuitem")).toHaveText(["Show only POST"]);
  await menu.getByRole("menuitem", { name: "Show only POST" }).click();
  await page.waitForURL((u) => u.searchParams.get("method") === "POST");

  await page.goto(allEnvs(PAGE));
  menu = await fieldMenu(page, 1, "Endpoint");
  await expect(menu).toContainText("Endpoint · POST /charge");
  await expect(menu.getByRole("menuitem")).toHaveText(["Show only this endpoint", "Open its requests in Explore", "Open its traces"]);
  expect(await seriousA11y(page, ".exa-menu")).toEqual([]);
  // Keyboard: an item is used with Enter.
  await menu.getByRole("menuitem", { name: "Show only this endpoint" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.searchParams.get("method") === "POST" && u.searchParams.get("path") === "/charge" && u.searchParams.get("app") === BILLING);

  await page.goto(allEnvs(PAGE));
  menu = await fieldMenu(page, 0, "App");
  await menu.getByRole("menuitem", { name: "Show only this app" }).click();
  await page.waitForURL((u) => u.searchParams.get("app") === SHOP);
});

test("filters by app, All apps by default, with an App column whose rows open scoped to their app", async ({ page }) => {
  const billingSummary = { ...SUMMARY, requests: 4200, client_errors: 20, server_errors: 60, p95_ms: 1820, apdex: 0.61 };
  await seedApps([
    { id: SHOP, slug: "shop", name: "Shop" },
    { id: BILLING, slug: "billing", name: "Billing", traffic: { summary: billingSummary, points: POINTS } },
  ]);
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: [{ ...ENDPOINTS[0], app_id: SHOP }, { ...ENDPOINTS[1], app_id: BILLING }] } });
  await signIn(page);

  await expect(chart(page)).toContainText("12,400 requests");
  await expect(endpointsTable(page).getByRole("columnheader")).toHaveText(["Method", "Endpoint", "App", "Requests", "4xx", "5xx", "p95", "Apdex"]);
  const rows = endpointsTable(page).locator("tbody tr");
  await expect(rows.nth(0).getByRole("cell").nth(2)).toHaveText("Shop");
  await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveText("Billing");
  // A row is one app's endpoint: its requests are that app's.
  const href = new URL((await endpointsTable(page).getByRole("link", { name: "/charge" }).getAttribute("href")) ?? "", "http://x");
  expect(href.searchParams.get("app")).toBe(BILLING);

  await page.getByRole("button", { name: "App: All apps" }).click();
  await page.getByRole("dialog", { name: "Apps" }).getByRole("link", { name: /^Billing/ }).click();
  await page.waitForURL((u) => u.searchParams.get("app") === BILLING);
  await expect(chart(page)).toContainText("4,200 requests");
  // One app in scope: its rows only, and no App column to repeat it.
  await expect(endpointsTable(page).getByRole("columnheader")).toHaveText(["Method", "Endpoint", "Requests", "4xx", "5xx", "p95", "Apdex"]);
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByRole("cell").nth(1)).toHaveText("/charge");

  expect(await seriousA11y(page)).toEqual([]);
});

// T10 (Figma 709:84759): an endpoint's traces ------------------------------------------------------

/** The Traces page's state an Open its traces link names. */
async function tracesLink(page: Page, row: string): Promise<URL> {
  const menu = await fieldMenu(page, row, "Endpoint");
  const href = await menu.getByRole("menuitem", { name: "Open its traces" }).getAttribute("href");
  await page.keyboard.press("Escape");
  return new URL(href ?? "", "http://x");
}

test("Open its traces opens the endpoint's traces of the row's app, in the page's environment and range", async ({ page }) => {
  await seedApps([
    { id: SHOP, slug: "shop", name: "Shop" },
    { id: BILLING, slug: "billing", name: "Billing" },
  ]);
  const routes = [{ ...ENDPOINTS[0], app_id: SHOP }, { ...ENDPOINTS[1], method: "post", app_id: BILLING }, { ...ENDPOINTS[0], path: "/files/{name}/a b", app_id: "" }];
  // Minute buckets up to now, so the last 10 minutes hold requests too.
  const recent = POINTS.map((p, i) => ({ ...p, ts: new Date(Math.floor(Date.now() / 60_000) * 60_000 - (POINTS.length - 1 - i) * 60_000).toISOString() }));
  await seed({ "": { summary: SUMMARY, points: recent, endpoints: routes }, production: { ...PRODUCTION, points: recent, endpoints: routes } });

  // An API range stays relative; the row's app wins, its method is upper case.
  await signIn(page, `${PAGE}?range=7d&env=production`);
  let link = await tracesLink(page, "/charge");
  expect(link.pathname).toBe("/project/shop/traces");
  expect(Object.fromEntries(link.searchParams)).toEqual({ range: "7d", env: "production", app: BILLING, method: "POST", path: "/charge" });

  // A row without an app, on a page without one, names no app; all environments say so, and the
  // route is encoded. (The page's app stands in for a row without one: traffic.test.ts.)
  await page.goto(`${PAGE}?range=24h&env=all`);
  link = await tracesLink(page, "/files/{name}/a b");
  expect(Object.fromEntries(link.searchParams)).toEqual({ env: "all", method: "GET", path: "/files/{name}/a b" });

  // Another relative range becomes its window ending now, in whole seconds.
  await page.goto(`${PAGE}?range=10m&env=all`);
  await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(3);
  link = await tracesLink(page, "/orders/{id}");
  const [from, to] = [link.searchParams.get("from") ?? "", link.searchParams.get("to") ?? ""];
  expect(from).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  expect(Date.parse(to) - Date.parse(from)).toBe(600_000);
  expect(Math.abs(Date.parse(to) - Date.now())).toBeLessThan(120_000);
  expect(link.searchParams.get("range")).toBe("1h");

  // A picked window without seconds gets them, so the Traces page reads it.
  const minute = (t: number) => new Date(Math.floor(t / 60_000) * 60_000).toISOString().slice(0, 16);
  const [start, end] = [minute(Date.now() - 30 * 60_000), minute(Date.now() + 60_000)];
  await page.goto(`${PAGE}?range=24h&env=all&from=${start}Z&to=${end}Z`);
  link = await tracesLink(page, "/orders/{id}");
  expect([link.searchParams.get("from"), link.searchParams.get("to")]).toEqual([`${start}:00Z`, `${end}:00Z`]);
});

test("Open its traces shows the endpoint's stored traces, and Back returns to Traffic", async ({ page }) => {
  await seedApps([
    { id: SHOP, slug: "shop", name: "Shop" },
    { id: BILLING, slug: "billing", name: "Billing" },
  ]);
  await seed({ "": { summary: SUMMARY, points: POINTS, endpoints: [{ ...ENDPOINTS[0], app_id: SHOP }, { ...ENDPOINTS[1], app_id: BILLING }] } });
  const trace = (n: number, path: string, app: string) => ({ trace_id: n.toString(16).padStart(32, "0"), start: new Date(Date.now() - n * 60_000).toISOString(), duration_ms: 120, root_status_code: 200, method: "POST", path, services: ["payments"], app_ids: [app] });
  await fetch(`${IDENTITY}/__fake/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rows: [trace(1, "/charge", BILLING), trace(2, "/charge", SHOP), trace(3, "/refunds", BILLING)] }) });
  try {
    await signIn(page, `${PAGE}?range=24h`);
    const menu = await fieldMenu(page, "/charge", "Endpoint");
    // The existing way in stays: the endpoint's requests in Explore.
    await expect(menu.getByRole("menuitem", { name: "Open its requests in Explore" })).toHaveAttribute("href", /\/project\/shop\/explore\?/);
    await menu.getByRole("menuitem", { name: "Open its traces" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.pathname === "/project/shop/traces");
    await expect(page.getByRole("heading", { level: 1, name: /Traces/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Change filter: Endpoint\s*=\s*POST \/charge$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "App: Billing" })).toBeVisible();
    await expect(page.getByRole("table", { name: "Stored traces" }).locator("tbody .trx-link")).toHaveText(["POST /charge"]);

    await page.goBack();
    await page.waitForURL((u) => u.pathname === PAGE && u.searchParams.get("range") === "24h");
    await expect(endpointsTable(page).locator("tbody tr")).toHaveCount(2);
  } finally {
    await fetch(`${IDENTITY}/__fake/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  }
});
