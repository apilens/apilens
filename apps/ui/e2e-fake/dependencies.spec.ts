// The Dependencies page against the fake identity (e2e-fake/fake-identity.ts), whose dependencies
// are in e2e-fake/fake-dependencies.ts: `/__fake/dependencies` seeds them, makes a read fail or
// wait, and lists the reads it answered. No email is sent by any test here.
import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";
import type { DependencyReadName, DependencySeed, FakeCall, FakeGroup, FakeRequests } from "./fake-dependencies.ts";

const IDENTITY = "http://localhost:18080";
const PAGE = "/project/shop/dependencies";
const SHOP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const BILLING = "8a2d3b4c-5e6f-4a71-9bac-1d2e3f4a5b6c";

const id = (n: number, length = 32) => n.toString(16).padStart(length, "0");
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const THREE_DAYS = 3 * 24 * 60;

const CHARGES = { method: "POST", path: "/v1/charges", app_id: SHOP };
const REFUNDS = { method: "POST", path: "/v1/refunds", app_id: SHOP };
const STAGING = { method: "GET", path: "/v1/invoices", app_id: BILLING, environment: "staging" };

const REQUESTS: FakeRequests[] = [
  { ...CHARGES, requests: 40_000, request_ms: 15_000_000 },
  { ...REFUNDS, requests: 8218, request_ms: 3_720_000 },
  { ...STAGING, requests: 1, request_ms: 1000 },
];
const GROUPS: FakeGroup[] = [
  { ...CHARGES, kind: "db", system: "postgresql", target: "payments", operation: "SELECT", requests: 40_000, calls: 200_000, total_ms: 2_800_000, max_ms: 412 },
  { ...REFUNDS, kind: "db", system: "postgresql", target: "payments", operation: "SELECT", requests: 6697, calls: 14_806, total_ms: 207_000, max_ms: 90 },
  { ...CHARGES, kind: "http", system: "http", target: "api.stripe.com", operation: "POST", requests: 8556, calls: 9412, errors: 212, total_ms: 2_240_000, max_ms: 4210 },
  { ...REFUNDS, kind: "db", system: "postgresql", target: "ledger", operation: "INSERT", requests: 8870, calls: 8870, total_ms: 7983, max_ms: 9.4 },
  { ...STAGING, kind: "db", system: "sqlite", operation: "SELECT", calls: 1, total_ms: 0.9 },
];
const http = { kind: "http", system: "http", target: "api.stripe.com", operation: "POST", name: "POST" } as const;
const stripe = (path: string) => ({ "url.full": `https://key:secret@api.stripe.com${path}?token=secret` });
const CALLS: FakeCall[] = [
  { ...http, ...CHARGES, trace_id: id(1), span_id: id(0xa1, 16), start: minutesAgo(30), duration_ms: 4210, status: "error", attributes: stripe("/v1/charges") },
  { ...http, ...REFUNDS, trace_id: id(2), span_id: id(0xa2, 16), start: minutesAgo(20), duration_ms: 731, attributes: stripe("/v1/refunds") },
  { ...http, ...CHARGES, trace_id: id(3), span_id: id(0xa3, 16), start: minutesAgo(10), duration_ms: 240, status: "error", attributes: stripe("/v1/tokens") },
  { ...CHARGES, kind: "db", system: "postgresql", target: "payments", operation: "SELECT", trace_id: id(4), span_id: id(0xb1, 16), start: minutesAgo(5), duration_ms: 412, name: "SELECT payment_methods" },
  { ...CHARGES, kind: "db", system: "postgresql", target: "payments", operation: "SELECT", trace_id: id(5), span_id: id(0xb2, 16), start: minutesAgo(2), duration_ms: 38, name: "SELECT customers" },
];
const DATA: DependencySeed = { requests: REQUESTS, groups: GROUPS, calls: CALLS };
const NAMES = ["postgresql · payments", "api.stripe.com", "postgresql · ledger", "sqlite"];
const STRIPE_CALLS = ["POST api.stripe.com/v1/charges", "POST api.stripe.com/v1/refunds", "POST api.stripe.com/v1/tokens"];
// With the drawer's Example calls tab: Overview is its default.
const OPEN_STRIPE = "sel_kind=http&sel_system=http&sel_target=api.stripe.com&sel_op=POST&tab=calls";

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
  return res;
};
const seed = (s: DependencySeed) => post("/__fake/dependencies", s);
/** The reads since the last seed, by name. */
async function reads(): Promise<Record<Exclude<DependencyReadName, "timeseries" | "apps" | "latency" | "endpoints" | "status">, Record<string, string>[]>> {
  const all = (await (await fetch(`${IDENTITY}/__fake/dependencies`)).json()) as { reads: { read: DependencyReadName; query: Record<string, string> }[] };
  const of = (name: DependencyReadName) => all.reads.filter((r) => r.read === name).map((r) => r.query);
  return { all: of("all"), kind: of("kind"), check: of("check"), calls: of("calls") };
}

/**
 * Until the page reacts to the person: its streamed copy has replaced the loading one. Then Live is
 * paused, as the Traces tests pause it: its read every 10 s would upset the reads a test counts or
 * delays. Only the Live test keeps it (`live: true`).
 */
const ready = async (page: Page, { live = false } = {}) => {
  await page.waitForFunction(() => {
    const heads = document.querySelectorAll(".trx-head");
    return heads.length === 1 && !heads[0].closest("[inert]") && Object.keys(heads[0]).some((k) => k.startsWith("__reactProps"));
  });
  if (!live) await page.evaluate(() => document.querySelector<HTMLButtonElement>('.exr-live[aria-pressed="true"]:not(:disabled)')?.click());
};
async function open(page: Page, query: string) {
  await page.goto(`${PAGE}?${query}`);
  await ready(page);
}
async function signIn(page: Page, next = `${PAGE}?env=all`, options: Record<string, unknown> = {}) {
  const { code } = (await (await post("/__fake/handoff", { next, ...options, wait: undefined, live: undefined })).json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`, { waitUntil: "commit" });
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname, { waitUntil: "commit" });
  if (options.wait !== false && new URL(next, "http://x").pathname === PAGE) await ready(page, { live: options.live === true });
}

const table = (page: Page) => page.getByRole("table", { name: "Dependencies" });
const names = (page: Page) => table(page).locator("tbody .trx-link");
const cells = (page: Page, row: number) => table(page).locator("tbody tr").nth(row).getByRole("cell");
const footer = (page: Page) => page.locator(".trx-foot");
const summary = (page: Page) => page.locator(".dpx-time");
/** The summary as `label value note`, a column each. */
const times = (page: Page) => summary(page).locator("> div").evaluateAll((all) => all.map((d) => [...d.children].map((c) => c.textContent).join(" ")));
/** The sidebar's Kind facet (facets.tsx): one checkbox per kind; Reset Kind shows every kind again. */
const kindList = (page: Page) => page.getByRole("list", { name: "Kind values" });
const kind = (page: Page, name: string) => kindList(page).getByRole("checkbox", { name, exact: true });
const allKinds = (page: Page) => page.getByRole("button", { name: "Reset Kind", exact: true }).click();
/** Folds the sidebar, as Hide filters does, for a check of the filter row at its full width from the next load on. */
const hideFacets = (page: Page) => page.evaluate(() => localStorage.setItem("apilens.dependencies.facets.hidden", "true"));
const refresh = (page: Page) => page.getByRole("button", { name: "Refresh dependencies" });
const box = (page: Page) => page.locator(".ps-box");
const bar = (page: Page) => page.getByRole("combobox", { name: "Filter dependencies" });
const typing = (page: Page) => page.getByRole("combobox", { name: "Value for Endpoint" });
const endpoints = (page: Page) => page.getByRole("listbox", { name: "Endpoint values" });
const byEndpoint = async (page: Page) => {
  await bar(page).click();
  await page.getByRole("listbox", { name: "Fields" }).getByRole("option", { name: "Endpoint" }).click();
};
const chip = (page: Page, endpoint: string) => page.getByRole("button", { name: new RegExp(`^Change filter: Endpoint\\s*=\\s*${endpoint}$`) });
const timeRange = (page: Page, name = "") => page.getByRole("group", { name: "Page filters" }).getByRole("button", { name: `Time range: ${name}` });
const drawer = (page: Page, name: string | RegExp = /./) => page.locator(".dpx-drawer").and(page.getByRole("dialog", { name }));
const facts = (page: Page) => drawer(page).locator(".dpx-facts dd");
const calls = (page: Page) => drawer(page).locator(".dpx-call__title");
/** Opens the drawer's Example calls tab, which adds `tab=calls` to the URL. */
const showCalls = (page: Page) => drawer(page).getByRole("tab", { name: "Example calls" }).click();
const choice = (page: Page, name: string) => drawer(page).getByRole("button", { name, exact: true });
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const expectParams = (page: Page, want: Record<string, string>) => expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toEqual(want);
const STRIPE = { sel_kind: "http", sel_system: "http", sel_target: "api.stripe.com", sel_op: "POST" };
/** STRIPE as OPEN_STRIPE opens it, on the Example calls tab. */
const STRIPE_CALLS_TAB = { ...STRIPE, tab: "calls" };

const pickRange = async (page: Page, name: string) => {
  await timeRange(page).click();
  await page.getByRole("radio", { name }).click();
};

test.beforeEach(async () => {
  await seed(DATA);
  await post("/__fake/apps", { apps: [{ id: SHOP, slug: "shop", name: "Shop" }, { id: BILLING, slug: "billing", name: "Billing" }] });
  const ep = (method: string, path: string, requests: number) => ({ method, path, requests, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 1, p95_ms: 1, app_id: SHOP });
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints: [ep("POST", "/v1/refunds", 8218), ep("POST", "/v1/charges", 40_000)] } } });
});
// Every spec shares one fake server: put back what this one changed.
test.afterEach(async () => {
  await seed({});
  await post("/__fake/traces", {});
  await post("/__fake/apps", { apps: [] });
  await post("/__fake/requests", { project: "shop", rows: null });
  await post("/__fake/traffic", { project: "shop", envs: {} });
  await post("/__fake/query-down", { project: "shop", down: false });
});

test("1. the sidebar opens the page, with the numbers of every request by total time", async ({ page }) => {
  await signIn(page, "/project/shop/traffic?env=production");
  const nav = page.getByRole("navigation", { name: "Pages" });
  const link = nav.getByRole("link", { name: "Dependencies" });
  // The area opens only once the page reacts to clicks.
  await expect(async () => {
    if (!(await link.isVisible())) await nav.getByRole("button", { name: "Traces" }).click();
    await expect(link).toBeVisible({ timeout: 500 });
  }).toPass();
  await link.click();
  await expect(page.getByRole("heading", { level: 1, name: "Dependencies" })).toBeVisible();
  await expectParams(page, { env: "production" });
  await expect(page.getByRole("button", { name: "About dependencies: What your requests call and wait for. Counted on every request, not sampled." })).toBeVisible();

  await expect(table(page).getByRole("columnheader")).toHaveText(["Dependency", "Operation", "Calls", "Failed", "Per request", "Average", "Slowest", "Of request time", "Total time"]);
  await expect(table(page).getByRole("columnheader", { name: "Total time" })).toHaveAttribute("aria-sort", "descending");
  // Each number orders the rows (p95 is hidden until the Columns menu shows it).
  await expect(table(page).getByRole("columnheader").getByRole("button")).toHaveText(["Calls", "Failed", "Per request", "Average", "Slowest", "Of request time", "Total time"]);
  await expect(names(page)).toHaveText(NAMES.slice(0, 3));
  await expect(cells(page, 0)).toHaveText(["postgresql · payments", "SELECT", "214,806", "–", "4.6", "14 ms", "412 ms", "16.1%", "50m 7s"]);
  await expect(cells(page, 1)).toHaveText(["api.stripe.com", "POST", "9,412", "212", "1.1", "238 ms", "4.21 s", "12.0%", "37m 20s"]);
  await expect(cells(page, 2)).toHaveText(["postgresql · ledger", "INSERT", "8,870", "–", "1.0", "0.9 ms", "9.4 ms", "<0.1%", "7.98 s"]);
  await expect(footer(page)).toHaveText("3 dependencies");
  expect(await times(page)).toEqual([
    "Request time 5h 12m 48,218 requests",
    "Own code 3h 44m 72%",
    "Databases 50m 15s 223,676 calls",
    "HTTP 37m 20s 9,412 calls",
    "Caches – None counted",
    "Queues – None counted",
  ]);
  await expect(kindList(page).getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(kindList(page).locator(".exf-label")).toHaveText(["Databases", "HTTP", "Caches", "Queues"]);
  // One read gave the summary and the table.
  expect(await reads()).toEqual({ all: [{ range: "24h", env: "production" }], kind: [], check: [], calls: [] });
});

test("2. a slow first load shows the frame with loading blocks, then the numbers", async ({ page }) => {
  await seed({ ...DATA, delay_ms: { all: 2500 } });
  await signIn(page, `${PAGE}?env=all`, { wait: false });
  await expect(footer(page)).toHaveText("Loading dependencies…");
  await expect(summary(page).locator("dt")).toHaveText(["Request time", "Own code", "Databases", "HTTP", "Caches", "Queues"]);
  await expect(summary(page).locator(".trx-bone")).toHaveCount(12);
  await expect(table(page).getByRole("columnheader")).toHaveCount(9);
  await expect(table(page).locator(".trx-bone").first()).toBeVisible();
  await expect(kind(page, "Queues")).toBeVisible();

  await expect(names(page)).toHaveText(NAMES);
  await expect(page.locator(".trx-bone")).toHaveCount(0);
  await expect(footer(page)).toHaveText("4 dependencies");
  // The browser used the server's answer.
  expect((await reads()).all).toHaveLength(1);

  // A slow part holds up no other.
  await seed({ ...DATA, delay_ms: { all: 4000, calls: 4000 } });
  await page.goto(`${PAGE}?env=all&dep=http&${OPEN_STRIPE}`, { waitUntil: "commit" });
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await expect(summary(page)).toHaveAttribute("aria-busy", "true");
  await expect(facts(page).first()).toHaveText("9,412");
  await expect(drawer(page).getByText("Loading example calls…")).toBeAttached();
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
  await expect(summary(page)).toContainText("223,677 calls");
});

test("3. the time range, app and environment change the URL, the controls and the read", async ({ page }) => {
  await post("/__fake/requests", { project: "shop", rows: [], environments: ["production", "staging"] });
  await seed({ ...DATA, groups: [...GROUPS, { kind: "cache", system: "redis", target: "cache", operation: "GET", app_id: BILLING, environment: "staging", start: minutesAgo(THREE_DAYS), calls: 10, total_ms: 12_000 }] });
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await pickRange(page, "Last 7 days");
  await expectParams(page, { range: "7d", env: "all" });
  await expect(timeRange(page, "Last 7 days")).toBeVisible();
  await expect(footer(page)).toHaveText("5 dependencies");

  await page.getByRole("button", { name: "App: All apps" }).click();
  await page.getByRole("dialog", { name: "Apps" }).getByRole("link", { name: "Billing" }).click();
  await expect(page.getByRole("button", { name: "App: Billing" })).toBeVisible();
  await expect(names(page)).toHaveText(["redis · cache", "sqlite"]);
  await page.getByRole("button", { name: "Environment: All environments" }).click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: "staging" }).click();
  await expect(page.getByRole("button", { name: "Environment: staging" })).toBeVisible();
  await expectParams(page, { range: "7d", env: "staging", app: BILLING });
  await expect.poll(async () => (await reads()).all.at(-1)).toEqual({ range: "7d", env: "staging", app: BILLING });
  await expect(summary(page)).toContainText("1 request");

  // A length the API has no name for becomes a window.
  await pickRange(page, "Last 10 minutes");
  await expect.poll(() => param(page, "from")).toMatch(/Z$/);
  expect(Date.parse(param(page, "to") ?? "") - Date.parse(param(page, "from") ?? "")).toBe(600_000);
  await expect.poll(async () => (await reads()).all.at(-1)).toMatchObject({ from: param(page, "from"), to: param(page, "to") });
});

test("4. a kind changes the table and leaves the summary", async ({ page }) => {
  const own: string[] = [];
  page.on("request", (r) => r.url().includes("part=summary") && own.push(r.url()));
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  const before = await times(page);
  await seed({ ...DATA, delay_ms: { kind: 700 } });
  for (const [name, dep, rows] of [
    ["Databases", "db", [NAMES[0], NAMES[2], NAMES[3]]],
    ["HTTP", "http", [NAMES[1]]],
  ] as const) {
    await kind(page, name).click();
    await expect(footer(page)).toHaveText("Loading dependencies…");
    expect(await times(page)).toEqual(before);
    await expect(kind(page, name)).toBeChecked();
    await expect(kindList(page).getByRole("checkbox", { checked: true })).toHaveCount(1);
    await expect(names(page)).toHaveText([...rows]);
    await expectParams(page, { env: "all", dep });
    expect((await reads()).kind.at(-1)).toEqual({ range: "24h", kind: dep });
    expect(await times(page)).toEqual(before);
  }
  for (const [name, dep, title] of [["Caches", "cache", "No cache calls"], ["Queues", "queue", "No queue calls"]] as const) {
    await kind(page, name).click();
    await expect(box(page)).toContainText(title);
    await expectParams(page, { env: "all", dep });
  }
  // All reads every kind, which refreshes the summary too.
  await seed({ ...DATA, requests: [...REQUESTS, { requests: 1, request_ms: 0 }] });
  await allKinds(page);
  await expect(names(page)).toHaveText(NAMES);
  await expect(summary(page)).toContainText("48,220 requests");

  await kind(page, "HTTP").click();
  await expect(names(page)).toHaveText([NAMES[1]]);
  await seed({ ...DATA, fail: ["all"] });
  await allKinds(page);
  await expect(box(page)).toContainText("Couldn’t load dependencies");
  await expect(summary(page)).toContainText("48,220 requests");
  await expect(page.getByText("Couldn’t load request time.")).toHaveCount(0);
  expect(own).toEqual([]);

  // A read of the summary alone that a refresh began does not fail it once every kind is shown.
  await seed(DATA);
  await kind(page, "HTTP").click();
  await expect(names(page)).toHaveText([NAMES[1]]);
  await seed({ ...DATA, fail: ["all"], delay_ms: { all: 2500 } });
  await refresh(page).click();
  await expect.poll(async () => (await reads()).all.length).toBe(1);
  await seed({ ...DATA, fail: ["all"], delay_ms: { all: 5500 } });
  await allKinds(page);
  await expect.poll(async () => (await reads()).all.length).toBe(1);
  await page.waitForTimeout(3000);
  await expect(footer(page)).toHaveText("Loading dependencies…");
  await expect(summary(page)).toContainText("48,220 requests");
  await expect(box(page)).toContainText("Couldn’t load dependencies", { timeout: 10_000 });
  await expect(summary(page)).toContainText("48,220 requests");
  own.length = 0;

  // A summary that had not arrived when a kind was picked is read on its own.
  await seed({ ...DATA, delay_ms: { all: 4000 } });
  await page.goto(`${PAGE}?env=all`, { waitUntil: "commit" });
  await ready(page);
  await kind(page, "HTTP").click();
  await expect(names(page)).toHaveText([NAMES[1]]);
  await expect(summary(page)).toHaveAttribute("aria-busy", "true");
  await expect(summary(page)).toContainText("48,219 requests");
  expect(own).toHaveLength(1);
});

test("5. an endpoint is picked from the busiest first, searched, changed and removed", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await byEndpoint(page);
  const options = endpoints(page).getByRole("option");
  await expect(options).toHaveText(["POST /v1/charges", "POST /v1/refunds"]);
  await typing(page).fill("nothing");
  await expect(endpoints(page).getByText("Nothing matches “nothing”.")).toBeVisible();
  await typing(page).fill("REFU");
  await expect(options).toHaveText(["POST /v1/refunds"]);
  await options.first().click();
  await expectParams(page, { env: "all", method: "POST", path: "/v1/refunds" });
  await expect(names(page)).toHaveText(["postgresql · payments", "postgresql · ledger"]);
  await expect(cells(page, 0).nth(2)).toHaveText("14,806");
  await expect(summary(page)).toContainText("8,218 requests");
  expect((await reads()).all.at(-1)).toEqual({ range: "24h", method: "POST", path: "/v1/refunds" });

  await expect(bar(page)).toBeFocused();
  await chip(page, "POST /v1/refunds").click();
  await options.filter({ hasText: "charges" }).click();
  await expectParams(page, { env: "all", method: "POST", path: "/v1/charges" });
  await expect(names(page)).toHaveText(NAMES.slice(0, 2));
  await expect(summary(page)).toContainText("40,000 requests");
  await page.getByRole("button", { name: "Remove filter: Endpoint is POST /v1/charges" }).click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(NAMES);
  await expect(bar(page)).toBeFocused();
  await expect(page.locator(".exp-menu")).toHaveCount(0);
  await page.keyboard.press("Escape");
  // The bar resets itself 150 ms after it loses the focus.
  await page.waitForTimeout(200);

  // A list the API cut short says so, and one it cannot give is an error in the menu only.
  const busy = Array.from({ length: 500 }, (_, i) => ({ method: "GET", path: `/busy/${i}`, requests: 1000 - i, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 1, p95_ms: 1, app_id: SHOP }));
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints: busy } } });
  await byEndpoint(page);
  await expect(endpoints(page).getByText("Only the 500 busiest endpoints are listed.")).toBeVisible();
  // Back to the fields, then the menu closes, then the bar lets the focus go.
  for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
  await expect(page.locator(".exp-menu")).toHaveCount(0);
  await page.waitForTimeout(200);
  await post("/__fake/query-down", { project: "shop", down: true });
  await byEndpoint(page);
  await expect(endpoints(page).getByText("Couldn’t load endpoints.")).toBeVisible();
  await expect(names(page)).toHaveText(NAMES);
});

test("5b. Clear drops the filter bar's filters, the kind among them, and keeps the page filters", async ({ page }) => {
  const clear = page.getByRole("button", { name: "Clear", exact: true });
  await signIn(page, `${PAGE}?range=7d&env=all`);
  await expect(names(page)).toHaveText(NAMES);
  await expect(clear).toHaveCount(0);
  // As the Explorer's Type and Outcome, the sidebar's kind is a filter of the bar too.
  await open(page, `range=7d&env=all&app=${SHOP}&method=POST&path=%2Fv1%2Fcharges&dep=http`);
  await expect(page.getByRole("button", { name: /^Change filter: Kind\s*=\s*HTTP$/ })).toBeVisible();
  await expect(summary(page)).toContainText("40,000 requests");
  await clear.click();
  await expectParams(page, { range: "7d", env: "all", app: SHOP });
  await expect(summary(page)).toContainText("48,218 requests");
  await expect(clear).toHaveCount(0);
  await expect(bar(page)).toBeFocused();
});

test("6. a row opens its drawer, another row changes it, and a modifier key opens the link", async ({ page, context }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await seed({ ...DATA, delay_ms: { calls: 2000 } });
  // Anywhere on the row opens it.
  const count = await cells(page, 1).nth(2).boundingBox();
  if (!count) throw new Error("the Calls cell has no box");
  await page.mouse.click(count.x + count.width / 2, count.y + count.height / 2);
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();
  await expectParams(page, { env: "all", ...STRIPE });
  await expect(facts(page)).toHaveText(["9,412", "212", "238 ms", "4.21 s", "37m 20s"]);
  await expect(drawer(page).getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  await showCalls(page);
  await expectParams(page, { env: "all", ...STRIPE_CALLS_TAB });
  await expect(drawer(page).getByText("Loading example calls…")).toBeAttached();
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
  await expect(drawer(page)).toContainText("From stored traces, so this is a sample. Select a call to open its trace.");
  await expect(table(page).locator('tr[aria-current="true"] .trx-link')).toHaveText("api.stripe.com");

  await choice(page, "Latest").click();
  await expect(calls(page)).toHaveText([...STRIPE_CALLS].reverse());
  await names(page).first().click();
  await expect(drawer(page, "SELECT postgresql · payments")).toBeVisible();
  await expect(calls(page)).toHaveText(["SELECT customers", "SELECT payment_methods"]);
  await expect(facts(page).first()).toHaveText("214,806");
  await expect(choice(page, "Latest")).toHaveAttribute("aria-pressed", "true");
  await expectParams(page, { env: "all", sel_kind: "db", sel_system: "postgresql", sel_target: "payments", sel_op: "SELECT", tab: "calls", calls: "latest" });
  const after = await reads();
  expect([after.all, after.kind, after.calls.length]).toEqual([[], [], 3]);

  await page.keyboard.press("Escape");
  const [tab] = await Promise.all([context.waitForEvent("page"), names(page).nth(1).click({ modifiers: ["ControlOrMeta"] })]);
  await expect(drawer(tab, "POST api.stripe.com")).toBeVisible();
  await expect(drawer(page)).toHaveCount(0);
});

test("7. Slowest, Latest and Failed only order and narrow the calls", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&${OPEN_STRIPE}`);
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
  await expect(choice(page, "Slowest")).toHaveAttribute("aria-pressed", "true");
  await expect(drawer(page).locator(".dpx-call__ms")).toHaveText(["4.21 s", "731 ms", "240 ms"]);
  await expect(drawer(page).locator(".dpx-call").getByText("Failed", { exact: true })).toHaveCount(2);
  const asked = { range: "24h", kind: "http", system: "http", target: "api.stripe.com", has_target: "true", operation: "POST", limit: "20" };
  expect((await reads()).calls).toEqual([{ ...asked, sort: "slowest" }]);

  await choice(page, "Failed only").click();
  await expect(calls(page)).toHaveText([STRIPE_CALLS[0], STRIPE_CALLS[2]]);
  await expectParams(page, { env: "all", ...STRIPE_CALLS_TAB, failed: "1" });
  await choice(page, "Latest").click();
  await expect(calls(page)).toHaveText([STRIPE_CALLS[2], STRIPE_CALLS[0]]);
  await expectParams(page, { env: "all", ...STRIPE_CALLS_TAB, failed: "1", calls: "latest" });
  await expect(choice(page, "Failed only")).toHaveAttribute("aria-pressed", "true");
  await expect(choice(page, "Slowest")).toHaveAttribute("aria-pressed", "false");
  expect((await reads()).calls.at(-1)).toEqual({ ...asked, sort: "latest", status: "error" });
  await choice(page, "Failed only").click();
  await expect(calls(page)).toHaveText([...STRIPE_CALLS].reverse());
  await choice(page, "Slowest").click();
  await expectParams(page, { env: "all", ...STRIPE_CALLS_TAB });
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
});

test("8. a call opens its trace at its span, and Back shows the drawer again", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&${OPEN_STRIPE}`);
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
  await expect(drawer(page).locator(".dpx-call__by").first()).toHaveText(/^Called by POST \/v1\/charges at (\d\d [A-Z][a-z]{2} )?\d\d:\d\d:\d\d$/);
  // The URL's credentials and query never reach the browser.
  expect(await page.content()).not.toContain("secret");
  const answer = await page.request.get(`/api/projects/shop/dependencies/calls?env=all&${OPEN_STRIPE}`);
  expect(await answer.text()).not.toContain("secret");

  await calls(page).first().click();
  await page.waitForURL((url) => url.pathname === `/project/shop/traces/${id(1)}`);
  expect([param(page, "start"), param(page, "span")]).toEqual([CALLS[0].start, id(0xa1, 16)]);
  await page.goBack();
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
  await expect(facts(page).first()).toHaveText("9,412");
});

test("9. Refresh brings new numbers, and an open drawer covers the controls under it", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&method=POST&path=%2Fv1%2Fcharges&dep=http`);
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await expect(summary(page)).toContainText("40,000 requests");
  const more = { ...DATA, requests: [...REQUESTS, { ...CHARGES, requests: 5, request_ms: 0 }], groups: [...GROUPS, { ...CHARGES, kind: "http" as const, system: "http", target: "api.sendgrid.com", operation: "POST", calls: 3, total_ms: 90 }] };
  await seed({ ...more, delay_ms: { kind: 800 } });
  await refresh(page).click();
  await expect(refresh(page)).toHaveAttribute("aria-busy", "true");
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await expect(names(page)).toHaveText(["api.stripe.com", "api.sendgrid.com"]);
  await expect(summary(page)).toContainText("40,005 requests");
  await expect(refresh(page)).not.toHaveAttribute("aria-busy", /./);
  await expectParams(page, { env: "all", method: "POST", path: "/v1/charges", dep: "http" });
  const once = await reads();
  expect([once.all.length, once.kind.length, once.check.length]).toEqual([1, 1, 0]);

  await names(page).first().click();
  await showCalls(page);
  await expect(calls(page)).toHaveText([STRIPE_CALLS[0], STRIPE_CALLS[2]]);
  // The drawer lies over Refresh, which is then out of reach.
  await expect(page.locator(".dpx .exr-head__end")).toHaveAttribute("inert", /.*/);

  // The focus never stays under the drawer: in the filter row, it closes it.
  await bar(page).focus();
  await expect(drawer(page)).toHaveCount(0);
  await expect(page.locator(".dpx .exr-head__end")).not.toHaveAttribute("inert", /.*/);
  // One click on a control in view works at every width (the sidebar folded, as the row is measured alone).
  await hideFacets(page);
  for (const width of [1100, 1230, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    await open(page, `env=all&${OPEN_STRIPE}`);
    await expect(calls(page)).toHaveCount(3);
    await page.getByRole("button", { name: "Environment: All environments" }).click();
    await expect(page.getByRole("dialog", { name: "Environments" })).toBeVisible();
    await expect(drawer(page)).toHaveCount(0);
  }
  await page.evaluate(() => localStorage.removeItem("apilens.dependencies.facets.hidden"));
  await page.setViewportSize({ width: 1100, height: 720 });
  await open(page, `env=all&${OPEN_STRIPE}`);
  await expect(calls(page)).toHaveCount(3);
  // The sidebar is beside the drawer, so its kinds stay in reach.
  await kind(page, "Databases").click();
  await expectParams(page, { env: "all", dep: "db" });
  await page.setViewportSize({ width: 1280, height: 720 });

  // Back does not open again what a click elsewhere closed (the sidebar folded again, so the drawer covers none of these).
  await hideFacets(page);
  await open(page, "env=all&method=POST&path=%2Fv1%2Fcharges&dep=http");
  await names(page).first().click();
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();
  // A click elsewhere on the page closes the drawer, and still does what it is for.
  await page.getByRole("button", { name: "App: All apps" }).click();
  await expect(drawer(page)).toHaveCount(0);
  await page.getByRole("link", { name: "Shop", exact: true }).click();
  await expectParams(page, { env: "all", app: SHOP, method: "POST", path: "/v1/charges", dep: "http" });
  await page.goBack();
  await expectParams(page, { env: "all", method: "POST", path: "/v1/charges", dep: "http" });
  await expect(drawer(page)).toHaveCount(0);
  await page.goForward();
  await expectParams(page, { env: "all", app: SHOP, method: "POST", path: "/v1/charges", dep: "http" });
  await page.setViewportSize({ width: 1440, height: 720 });
  await names(page).first().click();
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();
  await page.getByRole("button", { name: "Remove filter: Endpoint is POST /v1/charges" }).click();
  await expectParams(page, { env: "all", app: SHOP, dep: "http" });
  await expect(drawer(page)).toHaveCount(0);

  // Set from the keyboard, a filter closes it too, and the calls are read again for the next drawer.
  await names(page).first().click();
  await showCalls(page);
  await expect(calls(page)).toHaveCount(3);
  await seed(more);
  await timeRange(page).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("radio", { name: "Last 7 days" }).focus();
  await page.keyboard.press("Enter");
  await expectParams(page, { range: "7d", env: "all", app: SHOP, dep: "http" });
  await expect(drawer(page)).toHaveCount(0);
  await names(page).first().click();
  await showCalls(page);
  await expect(calls(page)).toHaveCount(3);
  expect((await reads()).calls.map((c) => c.range)).toEqual(["7d"]);
});

test("10. nothing counted, nothing matching and nothing lately each say so", async ({ page }) => {
  await seed({});
  await signIn(page);
  await expect(box(page).getByRole("heading")).toHaveText("No dependencies yet");
  await expect(box(page).locator("p")).toHaveText("Database, HTTP, cache and queue calls appear here once the SDK counts them.");
  for (const gone of [summary(page), table(page), footer(page)]) await expect(gone).toHaveCount(0);
  await expect(page.getByRole("button", { name: "App: All apps" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Environment: All environments" })).toBeVisible();
  await expect(refresh(page)).toBeVisible();
  expect((await reads()).check).toHaveLength(1);
  // The SDK tracing guide on the configured docs site, in a new tab.
  const setup = box(page).getByRole("link", { name: "Set up tracing" });
  await expect(setup).toHaveAttribute("href", "https://docs.apilens.ai/sdk-reference/tracing");
  await expect(setup).toHaveAttribute("target", "_blank");
  await expect(setup).toHaveAttribute("rel", "noreferrer");

  for (const [query, title, text] of [
    ["dep=queue", "No queue calls", "Your requests in staging didn’t call a queue in the last 24 hours."],
    ["method=POST&path=%2Fv1%2Fcharges", "No dependency calls", "Your requests to POST /v1/charges in staging didn’t call a dependency in the last 24 hours."],
    [`app=${SHOP}`, "No dependency calls", "Your requests in the Shop app in staging didn’t call a dependency in the last 24 hours."],
  ]) {
    await seed({ requests: [{ ...CHARGES, environment: "staging", requests: 3, request_ms: 30 }] });
    await open(page, `env=staging&${query}`);
    await expect(box(page).getByRole("heading")).toHaveText(title);
    await expect(box(page).locator("p")).toHaveText(text);
    await expect(page.locator(".dpx .exr-tools")).toBeVisible();
    for (const gone of [summary(page), table(page), footer(page)]) await expect(gone).toHaveCount(0);
    expect((await reads()).check).toEqual([]);
    await box(page).getByRole("button", { name: "Clear filters" }).click();
    await expectParams(page, { env: "staging" });
    await expect(box(page).getByRole("heading")).toHaveText("No dependencies yet");
  }

  // A path longer than the box stays inside it.
  const long = `/v1/${"organizations/{organization_id}/".repeat(8)}invoices`;
  await open(page, `env=staging&method=GET&path=${encodeURIComponent(long)}`);
  await expect(box(page).locator("p")).toHaveText(`No requests to GET ${long} in staging were counted in the last 24 hours.`);
  expect(await box(page).evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);

  // Something was counted, but not in the last 24 hours.
  await seed({ requests: REQUESTS, groups: [{ ...GROUPS[0], start: minutesAgo(THREE_DAYS) }] });
  await open(page, "env=staging");
  await expect(box(page).getByRole("heading")).toHaveText("No dependency calls");
  await expect(page.locator(".dpx .exr-tools")).toBeVisible();
  await expect(box(page).locator("p")).toHaveText("Your requests in staging didn’t call a dependency in the last 24 hours.");
  await box(page).getByRole("button", { name: "Show 7 days in all environments" }).click();
  await expectParams(page, { range: "7d", env: "all" });
  await expect(names(page)).toHaveText(["postgresql · payments"]);
  await open(page, "range=7d&env=staging");
  await box(page).getByRole("button", { name: "Show all environments" }).click();
  await expectParams(page, { range: "7d", env: "all" });
  await expect(names(page)).toHaveText(["postgresql · payments"]);
  await open(page, "env=all");
  await box(page).getByRole("button", { name: "Show the last 7 days" }).click();
  await expectParams(page, { range: "7d", env: "all" });

  // An app the project no longer lists has no name to show.
  await open(page, "env=all&app=00000000-0000-4000-8000-000000000000");
  await expect(box(page).locator("p")).toHaveText("No requests in this app were counted in the last 24 hours.");

  // Without requests it says nothing about what they called.
  await open(page, "env=nowhere");
  await expect(box(page).getByRole("heading")).toHaveText("No requests counted");
  await expect(box(page).locator("p")).toHaveText("No requests in nowhere were counted in the last 24 hours.");
});

test("11. only the part that failed says so, and Try again repairs it", async ({ page }) => {
  const again = box(page).getByRole("button", { name: "Try again" });
  const timeError = page.getByRole("alert").filter({ hasText: "Couldn’t load request time." });
  await seed({ ...DATA, fail: ["kind"] });
  await signIn(page, `${PAGE}?env=all&dep=http`);
  await expect(box(page)).toContainText("Couldn’t load dependencies");
  await expect(box(page)).toContainText("Your filters are kept. Try again, or choose a shorter time range.");
  await expect(summary(page)).toContainText("48,219 requests");
  await seed(DATA);
  await again.click();
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  expect([(await reads()).all.length, (await reads()).kind.length]).toEqual([0, 1]);

  await seed({ ...DATA, fail: ["all"] });
  await open(page, "env=all&dep=http");
  await expect(timeError).toBeVisible();
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await seed(DATA);
  await timeError.getByRole("button", { name: "Try again" }).click();
  await expect(summary(page)).toContainText("48,219 requests");
  expect([(await reads()).all.length, (await reads()).kind.length]).toEqual([1, 0]);

  // Both, with a kind and without.
  for (const query of ["env=all&dep=http", "env=all"]) {
    await seed({ ...DATA, fail: ["all", "kind"] });
    await open(page, query);
    await expect(box(page)).toContainText("Couldn’t load dependencies");
    await expect(summary(page)).toHaveCount(0);
    await seed(DATA);
    await again.click();
    await expect(names(page).filter({ hasText: "api.stripe.com" })).toBeVisible();
    await expect(summary(page)).toContainText("48,219 requests");
  }

  await seed({ ...DATA, fail: ["calls"] });
  await open(page, `env=all&${OPEN_STRIPE}`);
  await expect(drawer(page).getByRole("alert")).toContainText("Couldn’t load example calls.");
  await expect(names(page)).toHaveText(NAMES);
  await seed(DATA);
  await drawer(page).getByRole("button", { name: "Try again" }).click();
  await expect(calls(page)).toHaveText(STRIPE_CALLS);
  expect((await reads()).all).toEqual([]);

  // Without the project's apps the select stays, and an app in the URL can be let go.
  await post("/__fake/traces", { apps_down: true });
  await open(page, "env=all");
  await expect(names(page)).toHaveText(NAMES);
  await expect(page.getByRole("button", { name: "App: All apps" })).toBeVisible();
  await open(page, `env=all&app=${BILLING}`);
  await expect(names(page)).toHaveText(["sqlite"]);
  await page.getByRole("button", { name: "App: Unknown app" }).click();
  await page.getByRole("link", { name: "Show all apps" }).click();
  await expect(names(page)).toHaveText(NAMES);
  await expect(page.getByRole("button", { name: "App: All apps" })).toBeVisible();
});

test("12. a link, a reload and Back show the same view", async ({ page }) => {
  const link = `${PAGE}?range=7d&env=production&method=POST&path=%2Fv1%2Fcharges&dep=http&${OPEN_STRIPE}&calls=latest&failed=1`;
  const same = async () => {
    await expect(names(page)).toHaveText(["api.stripe.com"]);
    await expect(summary(page)).toContainText("40,000 requests");
    await expect(kind(page, "HTTP")).toBeChecked();
    await expect(timeRange(page, "Last 7 days")).toBeVisible();
    await expect(chip(page, "POST /v1/charges")).toBeVisible();
    await expect(calls(page)).toHaveText([STRIPE_CALLS[2], STRIPE_CALLS[0]]);
    await expect(choice(page, "Latest")).toHaveAttribute("aria-pressed", "true");
    await expect(choice(page, "Failed only")).toHaveAttribute("aria-pressed", "true");
    expect(page.url()).toContain(link);
  };
  await signIn(page, link);
  await same();
  // Nobody opened it here, so the focus stays where it was.
  await expect(drawer(page).getByRole("heading", { level: 2 })).not.toBeFocused();
  await page.reload();
  await ready(page);
  await same();

  // Close takes the drawer off the link; there is no page to go back to.
  await choice(page, "Close").click();
  await expect(drawer(page)).toHaveCount(0);
  await expectParams(page, { range: "7d", env: "production", method: "POST", path: "/v1/charges", dep: "http" });

  // The drawer is one entry, however many rows and choices were tried in it: Back closes it, and
  // does not open it again once it was closed.
  await open(page, "env=all");
  await expect(names(page)).toHaveText(NAMES);
  await kind(page, "Databases").click();
  await expectParams(page, { env: "all", dep: "db" });
  await expect(names(page)).toHaveCount(3);
  for (const leave of ["Back", "Close"]) {
    await names(page).nth(1).click();
    await expect(drawer(page, "INSERT postgresql · ledger")).toBeVisible();
    await showCalls(page);
    await names(page).first().click();
    await expect(drawer(page, "SELECT postgresql · payments")).toBeVisible();
    await choice(page, "Latest").click();
    await expect.poll(() => param(page, "calls")).toBe("latest");
    if (leave === "Back") await page.goBack();
    else await choice(page, "Close").click();
    await expect(drawer(page)).toHaveCount(0);
    await expectParams(page, { env: "all", dep: "db" });
  }
  await page.goBack();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(NAMES);
  await expect(drawer(page)).toHaveCount(0);
});

test("13. the keyboard picks an endpoint and a kind, and opens and closes a row", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await bar(page).focus();
  await page.keyboard.press("Enter");
  await expect(typing(page)).toBeFocused();
  await expect(endpoints(page).getByRole("option")).toHaveCount(2);
  await expect(endpoints(page).getByRole("option").first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(endpoints(page).getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "all", method: "POST", path: "/v1/charges" });
  await expect(chip(page, "POST /v1/charges")).toBeVisible();
  await expect(bar(page)).toBeFocused();
  await kind(page, "HTTP").focus();
  await page.keyboard.press("Space");
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await expect(kind(page, "HTTP")).toBeFocused();

  const row = names(page).first();
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(drawer(page).getByRole("heading", { level: 2 })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(choice(page, "Close")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(drawer(page)).toHaveCount(0);
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(drawer(page).getByRole("heading", { level: 2 })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(row).toBeFocused();

  // A menu of the shell that is open closes first.
  await page.keyboard.press("Enter");
  await expect(drawer(page)).toBeVisible();
  await page.getByRole("banner").getByRole("button").last().focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".org-pop")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".org-pop")).toHaveCount(0);
  await expect(drawer(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(row).toBeFocused();
});

test("14. a slow answer does not replace a newer one", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await seed({ ...DATA, delay_ms: { kind: 1500, calls: 1500 } });
  await kind(page, "Databases").click();
  await expect.poll(async () => (await reads()).kind.length).toBe(1);
  await seed(DATA);
  await kind(page, "HTTP").click();
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await page.waitForTimeout(1800);
  await expect(names(page)).toHaveText(["api.stripe.com"]);

  await allKinds(page);
  await expect(names(page)).toHaveText(NAMES);
  await seed({ ...DATA, delay_ms: { calls: 1500 } });
  await names(page).nth(1).click();
  await showCalls(page);
  await expect.poll(async () => (await reads()).calls.length).toBe(1);
  await seed(DATA);
  await names(page).first().click();
  const newer = ["SELECT payment_methods", "SELECT customers"];
  await expect(calls(page)).toHaveText(newer);
  await page.waitForTimeout(1800);
  await expect(calls(page)).toHaveText(newer);
  await expect(drawer(page, "SELECT postgresql · payments")).toBeVisible();
});

test("15. other, grouped and partly named dependencies", async ({ page }) => {
  const bare = { kind: "db", system: "mysql", target: "orders" } as const;
  await seed({
    requests: REQUESTS,
    groups: [
      { ...CHARGES, kind: "other", system: "files", target: "disk", operation: "READ", calls: 4, total_ms: 50_000 },
      { ...CHARGES, ...bare, calls: 3, total_ms: 40_000 },
      { ...CHARGES, ...bare, operation: "SELECT", calls: 3, total_ms: 30_000 },
      { ...CHARGES, kind: "http", system: "other", calls: 90, total_ms: 20_000 },
      { ...CHARGES, kind: "db", system: "sqlite", operation: "SELECT", calls: 2, total_ms: 10_000 },
      { ...CHARGES, kind: "queue", system: "kafka", target: "charges", calls: 2, total_ms: 1000 },
    ],
    calls: [
      { kind: "db", system: "sqlite", operation: "SELECT", trace_id: id(1), span_id: id(1, 16), name: "SELECT settings", duration_ms: 5 },
      { kind: "db", system: "sqlite", target: "elsewhere", operation: "SELECT", trace_id: id(2), span_id: id(2, 16), name: "SELECT elsewhere", duration_ms: 9 },
    ],
  });
  await signIn(page);
  await expect(names(page)).toHaveText(["files · disk", "mysql · orders", "mysql · orders", "Other HTTP calls", "sqlite", "kafka · charges"]);
  await expect(summary(page).locator("dt").last()).toHaveText("Other");
  await expect(summary(page).locator("> div").last()).toContainText("4 calls");
  await expect(cells(page, 1).nth(1)).toHaveText("–");

  const mixed = drawer(page).getByText("This dependency has no operation name, so other operations may be listed.");
  await names(page).nth(1).click();
  await expect(drawer(page, "mysql · orders")).toBeVisible();
  await showCalls(page);
  await expect(mixed).toBeVisible();
  await expect(drawer(page).getByText("No stored calls.")).toBeVisible();
  // The only one of its name has nothing to be mixed with.
  await names(page).last().click();
  await expect(drawer(page, "kafka · charges")).toBeVisible();
  await expect(mixed).toHaveCount(0);

  await expect(drawer(page).getByText("No stored calls.")).toBeVisible();
  const before = (await reads()).calls;
  expect(before.map((c) => "operation" in c)).toEqual([false, false]);
  await names(page).nth(3).click();
  await expect(drawer(page, "Other HTTP calls")).toContainText("These are many small dependencies counted together, so there is nothing more to show for them one by one.");
  await expect(facts(page).first()).toHaveText("90");
  await expect(choice(page, "Slowest")).toHaveCount(0);

  await names(page).nth(4).click();
  await expect(calls(page)).toHaveText(["SELECT settings"]);
  const asked = (await reads()).calls;
  expect(asked).toHaveLength(before.length + 1);
  expect(asked.at(-1)).toMatchObject({ system: "sqlite", target: "", has_target: "true" });
  await page.reload();
  await ready(page);
  await expect(calls(page)).toHaveText(["SELECT settings"]);

  await choice(page, "Close").click();
  await kind(page, "Other").click();
  await expect(names(page)).toHaveText(["files · disk"]);
  // Picked, it stays on offer without any calls.
  await seed(DATA);
  await open(page, "env=all&dep=other");
  await expect(box(page)).toContainText("No other calls");
  await expect(kind(page, "Other")).toBeChecked();
});

test("16. no stored calls, a call without an endpoint, and one from another day", async ({ page }) => {
  await signIn(page, `${PAGE}?range=7d&env=all&sel_kind=db&sel_system=postgresql&sel_target=ledger&sel_op=INSERT&tab=calls`);
  const none = "Traces are kept for only some requests, so a counted call may have no example.";
  await expect(drawer(page).getByText(`No stored calls. ${none}`)).toBeVisible();
  await choice(page, "Failed only").click();
  await expect(drawer(page).getByText(`No stored failed calls. ${none}`)).toBeVisible();

  const day = minutesAgo(THREE_DAYS);
  const { method: _method, path: _path, ...unknown } = CALLS[0];
  await seed({ ...DATA, calls: [{ ...unknown, start: new Date().toISOString() }, { ...CALLS[1], start: day }] });
  await open(page, `range=7d&env=all&${OPEN_STRIPE}`);
  const [, month] = new Date(day).toUTCString().split(", ")[1].split(" ").slice(0, 2);
  const date = `${day.slice(8, 10)} ${month} ${day.slice(11, 19)}`;
  await expect(drawer(page).locator(".dpx-call__by")).toHaveText([/^Called at \d\d:\d\d:\d\d$/, `Called by POST /v1/refunds at ${date}`]);
});

test("17. the 200 largest of 245 dependencies", async ({ page }) => {
  await seed({ requests: REQUESTS, groups: Array.from({ length: 245 }, (_, i) => ({ kind: "http", system: "http", target: `host-${i}.example.com`, operation: "GET", calls: 1, total_ms: 10_000 - i })) });
  await signIn(page);
  await expect(footer(page)).toHaveText("Showing the top 200 of 245 dependencies by total time");
  await expect(names(page)).toHaveCount(200);
  await expect(names(page).last()).toHaveText("host-199.example.com");
  // On a phone the summary wraps, so every kind is in view.
  await page.setViewportSize({ width: 390, height: 812 });
  expect(await summary(page).evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  // Between a desktop and a phone, a long endpoint gives way and the time stays whole (the sidebar folded).
  await hideFacets(page);
  for (const width of [1330, 1280, 1110, 960, 870]) {
    await page.setViewportSize({ width, height: 800 });
    await open(page, `env=all&method=GET&path=${encodeURIComponent("/v1/organizations/{organization_id}/projects/{project_id}/invoices")}&dep=http`);
    const row = await page.locator(".dpx .exr-tools").boundingBox();
    // The endpoint's pill, the first; the kind's follows it.
    const parts = await Promise.all([timeRange(page), page.locator(".dpx .exp-pill").first(), page.locator(".dpx .exp-pill__x").first()].map((l) => l.boundingBox()));
    if (!row || parts.some((c) => !c)) throw new Error("the filter row has a part without a box");
    const [time, endpoint, remove] = parts as { x: number; y: number; width: number; height: number }[];
    expect(await timeRange(page).locator(".exr-scope__text").evaluate((e) => e.scrollWidth <= e.clientWidth), `${width}`).toBe(true);
    expect(time.x + time.width <= endpoint.x || time.y + time.height <= endpoint.y, `${width}`).toBe(true);
    expect(remove.x + remove.width, `${width}`).toBeLessThanOrEqual(endpoint.x + endpoint.width);
    expect(endpoint.x + endpoint.width, `${width}`).toBeLessThanOrEqual(row.x + row.width);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page, "env=all");
  // Only the rows scroll.
  await names(page).last().scrollIntoViewIfNeeded();
  await expect(table(page).getByRole("columnheader", { name: "Total time" })).toBeInViewport();
  await expect(footer(page)).toBeInViewport();

  // In a window too short for its parts the page scrolls to its end, under a drawer that stays.
  await page.setViewportSize({ width: 844, height: 390 });
  await names(page).nth(1).click();
  await expect(drawer(page)).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished)));
  const placed = { x: 404, y: 48, width: 440, height: 342 };
  expect(await drawer(page).boundingBox()).toEqual(placed);
  await page.getByRole("main").evaluate((e) => e.scrollTo(0, e.scrollHeight));
  await expect(footer(page)).toBeInViewport({ ratio: 1 });
  expect(await drawer(page).boundingBox()).toEqual(placed);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(844);
});

test("18. a dependency the table does not list still shows its calls", async ({ page }) => {
  await signIn(page, `${PAGE}?env=production&method=POST&path=%2Fv1%2Frefunds&${OPEN_STRIPE}`);
  await expect(names(page)).toHaveText(["postgresql · payments", "postgresql · ledger"]);
  await expect(facts(page)).toHaveText(["–", "–", "–", "–", "–"]);
  await expect(calls(page)).toHaveText([STRIPE_CALLS[1]]);
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();

  await open(page, `env=staging&dep=http&${OPEN_STRIPE}`);
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();
  await expect(box(page)).toContainText("No HTTP calls");
  // The drawer covers a part of the box, not its button.
  await box(page).getByRole("button", { name: "Clear filters" }).focus();
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "staging" });
  await expect(drawer(page)).toHaveCount(0);
  await expect(names(page)).toHaveText(["sqlite"]);
});

test("19. names with HTML in them are text", async ({ page }) => {
  const html = '<img src=x onerror="window.hacked=1">';
  const group = { kind: "db", system: "postgresql", target: html, operation: "SELECT", method: "GET", path: `/${html}` } as const;
  await seed({ requests: REQUESTS, groups: [{ ...group, calls: 1, total_ms: 5 }], calls: [{ ...group, trace_id: id(1), span_id: id(1, 16), name: html, duration_ms: 5 }] });
  await signIn(page, `${PAGE}?env=all&method=GET&path=${encodeURIComponent(`/${html}`)}`);
  await expect(names(page)).toHaveText([`postgresql · ${html}`]);
  await expect(page.getByRole("button", { name: `Remove filter: Endpoint is GET /${html}` })).toBeVisible();
  await names(page).first().click();
  await showCalls(page);
  await expect(calls(page)).toHaveText([html]);
  await expect(drawer(page)).toContainText(`Called by GET /${html}`);
  expect(await page.locator(".dpx img").count()).toBe(0);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test("20. no serious accessibility problem on the page, its panel, drawer and states, light and dark", async ({ page }) => {
  test.setTimeout(180_000);
  const check = async (what: string, shown: Locator) => {
    await expect(shown).toBeVisible();
    // The drawer slides in; its colours are checked at rest.
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished)));
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    // Known: the Live button, the Explorer's too (traces.spec.ts), shows "Paused" and is still named "Live".
    expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`).filter((b) => b !== "label-content-name-mismatch: .exr-live"), what).toEqual([]);
  };
  await signIn(page);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await seed(DATA);
    await open(page, "env=all&dep=db&method=POST&path=%2Fv1%2Fcharges");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await check(`${theme} page`, names(page).first());
    await page.getByRole("button", { name: /^Change filter: Endpoint/ }).click();
    await check(`${theme} endpoints`, endpoints(page).getByRole("option").first());
    await open(page, `env=all&${OPEN_STRIPE}&failed=1`);
    await check(`${theme} drawer`, calls(page).first());
    await open(page, `env=all&${OPEN_STRIPE.replace("&tab=calls", "")}`);
    await check(`${theme} drawer overview`, drawer(page).getByText("Status codes"));
    await open(page, `env=all&${OPEN_STRIPE.replace("tab=calls", "tab=endpoints")}`);
    await check(`${theme} drawer endpoints`, drawer(page).getByRole("table", { name: "Endpoints that call it" }));
    await open(page, "env=all&sel_kind=db&sel_system=postgresql&sel_target=ledger&tab=calls");
    await check(`${theme} no calls`, drawer(page).getByText("No stored calls."));
    await open(page, "env=all&sel_kind=db&sel_system=other");
    await check(`${theme} grouped`, drawer(page).getByText("These are many small dependencies"));
    await open(page, "env=all&dep=queue");
    await check(`${theme} no match`, page.getByRole("button", { name: "Clear filters" }));
    await open(page, "env=all&from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z");
    await check(`${theme} nothing lately`, page.getByRole("button", { name: "Show the last 7 days" }));
    await seed({ ...DATA, fail: ["all", "calls"] });
    await open(page, `env=all&dep=http&${OPEN_STRIPE}`);
    await check(`${theme} summary and calls failed`, page.getByText("Couldn’t load request time."));
    await open(page, "env=all");
    await check(`${theme} failed`, page.getByText("Couldn’t load dependencies"));
    await seed({});
    await open(page, "env=all");
    await check(`${theme} nothing yet`, page.getByText("No dependencies yet"));
    await seed({ ...DATA, delay_ms: { all: 8000, calls: 8000 } });
    await page.goto(`${PAGE}?env=all&${OPEN_STRIPE}`, { waitUntil: "commit" });
    await ready(page);
    await check(`${theme} loading`, page.getByText("Loading dependencies…"));
  }
});

test("21. the environment is the default until one is picked, and then the remembered one", async ({ page }) => {
  await post("/__fake/requests", { project: "shop", rows: [], environments: ["production", "staging"] });
  const saved = () => page.evaluate(() => localStorage.getItem("apilens:env:shop"));
  const env = (name: string) => page.getByRole("button", { name: `Environment: ${name}` });
  await signIn(page, PAGE);
  await expect(names(page)).toHaveText(NAMES.slice(0, 3));
  await expect(env("production")).toBeVisible();
  await expectParams(page, { env: "production" });
  await kind(page, "HTTP").click();
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  expect(await saved()).toBeNull();
  await page.goBack();
  await expect(names(page)).toHaveText(NAMES.slice(0, 3));

  await env("production").click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: "staging" }).click();
  await expect(names(page)).toHaveText(["sqlite"]);
  expect(await saved()).toBe("staging");
  await page.goto(PAGE);
  await expect(env("staging")).toBeVisible();
  await expect(names(page)).toHaveText(["sqlite"]);
  await expectParams(page, { env: "staging" });
});

test("22. a session that ends while the page is open leads to sign-in", async ({ page }) => {
  // Near its end from the start: the page still reads with it, a route handler must renew it first.
  await signIn(page, `${PAGE}?env=all`, { expires_in: 60, refreshable: false });
  // The sidebar counts apps through a route handler as soon as the page is shown, so no click is needed.
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("reason") === "session_expired");
});

test("23. the route handlers refuse another project and calls of no dependency", async ({ page }) => {
  await signIn(page);
  const get = async (path: string) => {
    const res = await page.request.get(`/api/projects/${path}`);
    return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
  };
  for (const part of ["dependencies?env=all", "dependencies?env=all&dep=db&part=summary", `dependencies/calls?env=all&${OPEN_STRIPE}`]) {
    expect(await get(`other-shop/${part}`), part).toEqual({ status: 404, body: { ok: false, code: "not_found" } });
    expect((await get(`Not_A_Slug/${part}`)).status, part).toBe(422);
    expect((await get(`shop/${part}`)).body.ok, part).toBe(true);
  }
  for (const query of ["env=all", "env=all&sel_kind=http", `env=all&dep=db&${OPEN_STRIPE}`]) {
    const refused = await get(`shop/dependencies/calls?${query}`);
    expect([refused.status, refused.body.ok, "calls" in refused.body], query).toEqual([422, false, false]);
  }
});

test("24. the sidebar counts kinds, failed calls and apps, and Failed only narrows the rows without a read", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  const menu = page.getByRole("region", { name: "Filters" });
  // Counted over every kind and app, whatever is picked: the page's summary gives the kinds and failed calls.
  await expect(kindList(page).locator(".exf-count").first()).toHaveAttribute("title", "223,677 calls");
  await expect(menu.getByRole("list", { name: "Status values" }).locator(".exf-count")).toHaveAttribute("title", "212 calls");
  await expect(menu.getByRole("list", { name: "App values" }).locator(".exf-label")).toHaveText(["Shop", "Billing"]);

  const before = (await reads()).all.length;
  await menu.getByRole("checkbox", { name: "Failed calls" }).click();
  await expectParams(page, { env: "all", failed_only: "1" });
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await expect(footer(page)).toContainText("1 with failed calls");
  expect((await reads()).all.length).toBe(before);
  // With a kind of no failed call, the page says so and shows every dependency again in one click.
  await kind(page, "Databases").click();
  await expect(box(page)).toContainText("No dependency with failed calls");
  await page.getByRole("button", { name: "Show every dependency" }).click();
  await expectParams(page, { env: "all", dep: "db" });
  await expect(names(page)).toHaveText([NAMES[0], NAMES[2], NAMES[3]]);

  // An app filter from the sidebar; Reset clears the sidebar's filters and keeps the time range.
  await menu.getByRole("list", { name: "App values" }).getByRole("checkbox", { name: "Shop" }).click();
  await expectParams(page, { env: "all", dep: "db", app: SHOP });
  await page.locator(".exf-reset").click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(NAMES);

  // Hide filters folds the sidebar and is remembered; the URL stays as it was.
  await page.getByRole("button", { name: "Hide filters" }).click();
  await expect(page.locator(".shell-menu")).toHaveAttribute("data-ex-hidden", /.*/);
  await page.reload();
  await ready(page);
  await expect(page.getByRole("button", { name: "Show filters" })).toBeVisible();
  await page.getByRole("button", { name: "Show filters" }).click();
  await expect(page.locator(".shell-menu")).not.toHaveAttribute("data-ex-hidden", /.*/);
  await expectParams(page, { env: "all" });
});

test("25. the chart shows own code and calls over the range, zooms to a bar, and fails alone", async ({ page }) => {
  await seed({ ...DATA, fail: ["timeseries"] });
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  const chart = page.locator(".dpx-chart");
  await expect(chart).toContainText("Couldn’t load the chart just now.");
  await seed(DATA);
  await chart.getByRole("button", { name: "Try again" }).click();
  await expect(chart.locator(".exc-legend__sum")).toContainText("48,219 requests");
  await expect(chart.locator(".exc-legend__lv")).toHaveText(["Own code", "Dependencies"]);
  // With a kind, that kind is lifted out and the other calls join own code.
  await kind(page, "HTTP").click();
  await expect(chart.locator(".exc-legend__lv")).toHaveText(["Own code and other calls", "HTTP"]);

  // The keyboard picks the last bar; Filter to selected range sets from and to, and keeps the kind.
  await chart.getByRole("group", { name: /^Request time over time: / }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Filter to selected range" }).click();
  await expect.poll(() => [param(page, "from"), param(page, "to"), param(page, "dep")]).toEqual([expect.any(String), expect.any(String), "http"]);
  await expect.poll(async () => (await reads()).kind.at(-1)).toMatchObject({ kind: "http", from: param(page, "from"), to: param(page, "to") });
});

test("26. a view keeps the filters and Failed only, says when they changed, and can be left and deleted", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&dep=http&failed_only=1`);
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await page.getByRole("button", { name: "Save view" }).click();
  const form = page.getByRole("dialog", { name: "Save view" });
  await form.getByRole("textbox", { name: "Name" }).fill("Failing HTTP");
  await form.getByRole("button", { name: "Save view" }).click();
  const title = (name: string) => page.getByRole("button", { name: `${name}. Saved views`, exact: true });
  await expect(title("View: Failing HTTP")).toBeVisible();
  const view = param(page, "view") as string;
  await expectParams(page, { env: "all", dep: "http", failed_only: "1", view });

  // A filter from the sidebar keeps the view open and marks it changed; an open drawer is not a change.
  await kind(page, "Databases").click();
  await expectParams(page, { env: "all", dep: "db", failed_only: "1", view });
  await expect(title("View: Failing HTTP, unsaved changes")).toBeVisible();
  await kind(page, "HTTP").click();
  await expect(title("View: Failing HTTP")).toBeVisible();
  await names(page).first().click();
  await expect(drawer(page)).toBeVisible();
  expect(param(page, "view")).toBe(view);
  await page.keyboard.press("Escape");
  await expect(title("View: Failing HTTP")).toBeVisible();

  // Opened from the plain page, it brings its filters back; leaving goes back to Dependencies.
  await open(page, "env=all");
  await expect(names(page)).toHaveText(NAMES);
  await title("Dependencies").click();
  await page.getByRole("menuitemradio", { name: "Failing HTTP" }).click();
  await expectParams(page, { env: "all", dep: "http", failed_only: "1", view });
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  await page.getByRole("button", { name: "Leave this view, back to Dependencies" }).click();
  await expectParams(page, { env: "all" });

  // The fake server keeps views for its whole life, so the test takes its own away.
  await page.goBack();
  await title("View: Failing HTTP").click();
  await page.getByRole("menuitem", { name: "Edit view…" }).click();
  const edit = page.getByRole("dialog", { name: "Edit view" });
  await edit.getByRole("button", { name: "Delete view" }).click();
  await edit.getByRole("button", { name: "Delete view" }).click();
  await title("Dependencies").click();
  await expect(page.getByText("No saved views yet.")).toBeVisible();
});

test("27. Columns hides and remembers columns, and Export writes the rows shown", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  const heads = table(page).getByRole("columnheader");
  await page.getByRole("button", { name: "Columns" }).click();
  const menu = page.getByRole("dialog", { name: "Columns" });
  await expect(menu.getByRole("checkbox", { name: "Dependency" })).toBeDisabled();
  await menu.getByRole("checkbox", { name: "Per request" }).uncheck();
  await menu.getByRole("checkbox", { name: "Slowest" }).uncheck();
  await page.keyboard.press("Escape");
  const shown = () => heads.evaluateAll((all) => all.filter((h) => getComputedStyle(h).display !== "none").map((h) => h.textContent?.trim()));
  await expect.poll(shown).toEqual(["Dependency", "Operation", "Calls", "Failed", "Average", "Of request time", "Total time"]);
  await page.reload();
  await ready(page);
  await expect.poll(shown).toEqual(["Dependency", "Operation", "Calls", "Failed", "Average", "Of request time", "Total time"]);
  await page.getByRole("button", { name: "Columns" }).click();
  await page.getByRole("dialog", { name: "Columns" }).getByRole("button", { name: "Reset columns" }).click();
  await page.keyboard.press("Escape");
  // Reset shows every column, p95 too, as the Traces menu's Reset does.
  await expect.poll(async () => (await shown()).length).toBe(10);

  // Export writes the rows the table shows, Failed only included, as CSV and as JSON.
  await page.getByRole("region", { name: "Filters" }).getByRole("checkbox", { name: "Failed calls" }).click();
  await expect(names(page)).toHaveText(["api.stripe.com"]);
  for (const format of ["CSV", "JSON"] as const) {
    await page.getByRole("button", { name: "Export dependencies" }).click();
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: `Download as ${format}` }).click()]);
    expect(file.suggestedFilename()).toMatch(new RegExp(`^apilens-shop-dependencies-24h-\\d{8}T\\d{6}Z\\.${format.toLowerCase()}$`));
    const text = await (await file.createReadStream()).toArray().then((b) => Buffer.concat(b).toString("utf8"));
    if (format === "CSV") expect(text.split("\r\n").slice(0, 2)).toEqual([
      "kind,system,target,operation,requests,calls,errors,calls_per_request,avg_ms,max_ms,total_ms,share_of_request_ms,share_of_requests",
      expect.stringMatching(/^http,http,api\.stripe\.com,POST,8556,9412,212,/),
    ]);
    else expect((JSON.parse(text) as { target: string }[]).map((r) => r.target)).toEqual(["api.stripe.com"]);
  }
  // Nothing to export while nothing is shown.
  await kind(page, "Caches").click();
  await expect(page.getByRole("button", { name: "Export dependencies" })).toBeDisabled();
});

test("28. Live reads again every 10 s until it is paused, and waits for a relative range", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, `${PAGE}?env=all`, { live: true });
  await expect(names(page)).toHaveText(NAMES);
  const live = page.getByRole("button", { name: "Live" });
  await expect(live).toHaveAttribute("aria-pressed", "true");
  // New numbers arrive by themselves, the chart's with them (a seed also clears the reads counted).
  await seed({ ...DATA, requests: [...REQUESTS, { ...CHARGES, requests: 1, request_ms: 0 }] });
  await expect(summary(page)).toContainText("48,220 requests", { timeout: 15_000 });
  await expect(page.locator(".dpx-chart .exc-legend__sum")).toContainText("48,220 requests");

  await live.click();
  await expect(live).toHaveAttribute("aria-pressed", "false");
  await expect(live).toHaveText("Paused");
  const paused = (await reads()).all.length;
  await page.waitForTimeout(11_000);
  expect((await reads()).all.length).toBe(paused);

  // A fixed window has nothing newer.
  await open(page, `env=all&from=${encodeURIComponent(minutesAgo(120))}&to=${encodeURIComponent(minutesAgo(60))}`);
  await expect(live).toBeDisabled();
});

test("29. a header orders the rows, p95 shows from stored calls, and System, Target, Operation narrow the rows", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  const header = (name: string) => table(page).getByRole("columnheader", { name });
  // A failed call has Explore's dot; the share of request time has a bar.
  await expect(cells(page, 1).nth(3).locator(".dpx-fdot")).toHaveCount(1);
  await expect(cells(page, 0).nth(3).locator(".dpx-fdot")).toHaveCount(0);
  await expect(table(page).locator(".dpx-share__fill")).toHaveCount(4);

  // A header orders the rows here, without a read; Total time is the API's order again.
  const before = (await reads()).all.length;
  await header("Failed").getByRole("button").click();
  await expectParams(page, { env: "all", order: "failed" });
  await expect(header("Failed")).toHaveAttribute("aria-sort", "descending");
  await expect(names(page)).toHaveText([NAMES[1], NAMES[0], NAMES[2], NAMES[3]]);
  expect((await reads()).all.length).toBe(before);

  // p95 is read only once its column shows: exact here, as every stored call stands for itself.
  await page.getByRole("button", { name: "Columns" }).click();
  await page.getByRole("dialog", { name: "Columns" }).getByRole("checkbox", { name: "p95 per call" }).check();
  await page.keyboard.press("Escape");
  await expect(cells(page, 0).nth(7)).toHaveText(/4[.,]?2/);
  await header("p95 per call").getByRole("button").click();
  await expectParams(page, { env: "all", order: "p95" });
  // Those without a stored call go last, with a dash.
  await expect(names(page)).toHaveText([NAMES[1], NAMES[0], NAMES[2], NAMES[3]]);
  await expect(cells(page, 3).nth(7)).toHaveText("–");
  await header("Total time").getByRole("button").click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(NAMES);

  // System, Target and Operation list the values of the rows read and narrow them here.
  const pickValue = async (field: string, value: string) => {
    // As the Traces tests' openField: the bar keeps the focus after a pick, with its menu closed.
    await page.waitForTimeout(200);
    await bar(page).focus();
    if (!(await page.getByRole("listbox", { name: "Fields" }).isVisible())) await page.keyboard.press("ArrowDown");
    await page.getByRole("listbox", { name: "Fields" }).getByRole("option", { name: field }).click();
    await page.getByRole("listbox", { name: `${field} values` }).getByRole("option", { name: value, exact: true }).click();
  };
  await pickValue("System", "postgresql");
  await expectParams(page, { env: "all", system: "postgresql" });
  await expect(names(page)).toHaveText([NAMES[0], NAMES[2]]);
  await expect(footer(page)).toHaveText("2 of 4 dependencies match");
  await pickValue("Operation", "INSERT");
  await expectParams(page, { env: "all", system: "postgresql", op: "INSERT" });
  await expect(names(page)).toHaveText([NAMES[2]]);
  await pickValue("Target", "payments");
  await expect(box(page)).toContainText("No dependency matches these filters");
  await page.getByRole("button", { name: "Show every dependency" }).click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(NAMES);
  expect((await reads()).all.length).toBe(before);
});

test("30. the drawer's tabs show the overview, endpoints and apps, and j / k walk the rows", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await names(page).nth(1).click();
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();
  // Whichever dependency it shows.
  const d = drawer(page);
  const tab = (name: string) => d.getByRole("tab", { name });
  await expect(d.getByRole("tab")).toHaveText(["Overview", "Endpoints", "Apps", "Example calls"]);

  // Overview: the calls over time (exact), the percentiles and, for HTTP, the status codes of the stored calls.
  await expect(tab("Overview")).toHaveAttribute("aria-selected", "true");
  await expect(d.getByRole("img", { name: /^9,412 calls, 212 failed/ })).toBeVisible();
  await expect(d.locator(".dpx-pcts dd")).toHaveText(["731 ms", "4.21 s", "4.21 s"]);
  await expect(d).toContainText("From 3 stored calls.");
  await expect(d.getByRole("list", { name: "Status codes" }).locator("li")).toHaveText(["2xx1", "5xx2"]);
  await expect(d).toContainText("502 × 2 · 200 × 1");
  const overview = (await reads()).all.length;

  // ←/→ move between the tabs; the tab is in the URL and reads nothing of the table.
  await tab("Overview").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab("Endpoints")).toBeFocused();
  await expectParams(page, { env: "all", ...STRIPE, tab: "endpoints" });
  const endpoints = d.getByRole("table", { name: "Endpoints that call it" });
  await expect(endpoints.locator("tbody tr")).toHaveText([/^POST \/v1\/charges9,412212/]);

  // j / k walk the rows with the tab kept; the open row stays marked.
  await page.keyboard.press("k");
  await expect(drawer(page, "SELECT postgresql · payments")).toBeVisible();
  await expectParams(page, { env: "all", sel_kind: "db", sel_system: "postgresql", sel_target: "payments", sel_op: "SELECT", tab: "endpoints" });
  await expect(endpoints.locator("tbody tr td:first-child")).toHaveText(["POST /v1/charges", "POST /v1/refunds"]);
  await expect(table(page).locator('tr[aria-current="true"] .trx-link')).toHaveText("postgresql · payments");
  await expect(drawer(page).getByRole("button", { name: "Previous dependency" })).toBeDisabled();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(drawer(page, "INSERT postgresql · ledger")).toBeVisible();
  // (The footer's buttons lie under the dev server's overlay in this corner; k is the same.)
  await page.keyboard.press("k");
  await expect(drawer(page, "POST api.stripe.com")).toBeVisible();

  // Apps: the busiest apps' calls to it; an app narrows the page to it.
  await tab("Apps").click();
  const apps = d.getByRole("table", { name: "Apps that call it" });
  await expect(apps.locator("tbody tr")).toHaveText([/^Shop9,412212/]);
  await apps.getByRole("link", { name: "Shop" }).click();
  await expectParams(page, { env: "all", app: SHOP, ...STRIPE, tab: "apps" });

  // An endpoint narrows the page to it, the drawer still open on it.
  await tab("Endpoints").click();
  await endpoints.getByRole("link", { name: "POST /v1/charges" }).click();
  await expectParams(page, { env: "all", app: SHOP, method: "POST", path: "/v1/charges", ...STRIPE, tab: "endpoints" });
  await expect(d).toBeVisible();
  expect((await reads()).all.length).toBeGreaterThan(overview);

  // A failed read says so in its tab, and Try again repairs it.
  await seed({ ...DATA, fail: ["endpoints"] });
  // Refresh is under the drawer; a tab shown again reads again.
  await tab("Overview").click();
  await tab("Endpoints").click();
  await expect(d.getByRole("alert")).toContainText("Couldn’t load the endpoints.");
  await seed(DATA);
  await d.getByRole("button", { name: "Try again" }).focus();
  await page.keyboard.press("Enter");
  await expect(endpoints.locator("tbody tr")).toHaveCount(1);
});

test("31. at a narrow width the filter bar's values stay in view, and a filter keeps Clear beside it", async ({ page }) => {
  // About the staging window where both went wrong: sidebar shown, page filters before the bar.
  await page.setViewportSize({ width: 1202, height: 857 });
  await signIn(page);
  await expect(names(page)).toHaveText(NAMES);
  await page.waitForTimeout(200);
  await bar(page).focus();
  if (!(await page.getByRole("listbox", { name: "Fields" }).isVisible())) await page.keyboard.press("ArrowDown");
  await page.getByRole("listbox", { name: "Fields" }).getByRole("option", { name: "System" }).click();
  const values = page.getByRole("listbox", { name: "System values" });
  await expect(values).toBeVisible();
  const box = await values.boundingBox();
  expect(box && box.x + box.width).toBeLessThanOrEqual(1202);
  expect(box && box.x).toBeGreaterThanOrEqual(0);
  await values.getByRole("option", { name: "postgresql", exact: true }).click();
  await expectParams(page, { env: "all", system: "postgresql" });

  // Clear is on the pill's line.
  const pill = await page.locator(".dpx .exp-pill").first().boundingBox();
  const clear = await page.getByRole("button", { name: "Clear", exact: true }).boundingBox();
  expect(pill && clear && Math.abs(pill.y + pill.height / 2 - (clear.y + clear.height / 2))).toBeLessThan(4);
  await expect(footer(page)).toHaveText("2 of 4 dependencies match");
});
