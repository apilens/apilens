// The Traces area against the fake identity (e2e-fake/fake-identity.ts), whose stored traces are in
// e2e-fake/fake-traces.ts: `/__fake/traces` seeds them, makes a read fail or wait, and lists the
// reads it answered. No email is sent by any test here.
import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";
import type { FakeTrace, TraceReadName, TraceSeed } from "./fake-traces.ts";

const IDENTITY = "http://localhost:18080";
const PAGE = "/project/shop/traces";
const SPANS = "/project/shop/spans";
const SHOP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const BILLING = "8a2d3b4c-5e6f-4a71-9bac-1d2e3f4a5b6c";

const id = (n: number) => n.toString(16).padStart(32, "0");
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const CHARGE: FakeTrace = {
  trace_id: id(1), start: minutesAgo(5), duration_ms: 2410, root_status_code: 500, method: "POST", path: "/v1/charges", consumer_id: "acme",
  services: ["payments-api", "ledger"], db_ms: 1080, http_ms: 895, app_ids: [SHOP],
  stored_spans: [
    { name: "POST /v1/charges", kind: "server", duration_ms: 2410, status: "error" },
    { name: "SELECT payment_methods", span_id: "00000000000000a1", kind: "db", duration_ms: 412, dep_kind: "db", attributes: { "db.system": "postgresql", "db.statement": "SELECT * FROM payment_methods" } },
    { name: "SELECT payment_methods", kind: "db", duration_ms: 20, dep_kind: "db" },
    { name: "POST api.bank.example", kind: "http", duration_ms: 895, dep_kind: "http", attributes: { "http.status_code": "402" } },
  ],
};
const CUSTOMER: FakeTrace = {
  trace_id: id(2), start: minutesAgo(10), duration_ms: 512, root_status_code: 200, method: "GET", path: "/v1/customers/{id}", consumer_id: "globex",
  services: ["payments-api"], db_ms: 498, app_ids: [SHOP],
  stored_spans: [
    { name: "GET /v1/customers/{id}", kind: "internal", duration_ms: 512 },
    { name: "redis GET", kind: "client", duration_ms: 2, dep_kind: "cache", attributes: { "db.system": "redis" } },
  ],
};
const JOB: FakeTrace = {
  trace_id: id(3), start: minutesAgo(15), duration_ms: 1200, kind: "job", job_name: "send-invoices", services: ["worker"], app_ids: [SHOP],
  stored_spans: [{ name: "publish invoices", kind: "producer", duration_ms: 1200, dep_kind: "queue" }],
};
const LOOSE: FakeTrace = {
  trace_id: id(4), start: minutesAgo(20), duration_ms: 3, kind: "unattributed", root_name: "poll queue", services: ["worker"], app_ids: [BILLING],
  stored_spans: [{ name: "poll queue", kind: "consumer", duration_ms: 3, status: "error", dep_kind: "other" }],
};
const REFUND: FakeTrace = { trace_id: id(5), start: minutesAgo(25), duration_ms: 90, root_status_code: 422, method: "POST", path: "/v1/refunds", environment: "staging", services: ["payments-api"], app_ids: [BILLING] };
const OLD: FakeTrace = { trace_id: id(6), start: minutesAgo(3 * 24 * 60), duration_ms: 0.4, root_status_code: 200, method: "GET", path: "/v1/invoices", services: ["payments-api"], app_ids: [SHOP] };
const ROWS = [CHARGE, CUSTOMER, JOB, LOOSE, REFUND, OLD];

/** The title of a trace that has no name, such as one the fake server does not hold. */
const unnamed = (traceId: string) => `Trace ${traceId.slice(0, 8)}…${traceId.slice(-6)}`;

/** `n` traces of one endpoint, a second apart, each a millisecond shorter than the one before it. */
const many = (n: number): FakeTrace[] => Array.from({ length: n }, (_, i) => ({ trace_id: id(1000 + i), start: new Date(Date.now() - 60_000 - i * 1000).toISOString(), duration_ms: 900 - i, root_status_code: 200, method: "GET", path: `/items/${i}`, stored_spans: [{ name: "SELECT items", duration_ms: 500 - i }] }));

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
  return res;
};
const seed = (s: TraceSeed) => post("/__fake/traces", s);
/** The queries of one read since the last seed. */
async function reads(read: TraceReadName): Promise<Record<string, string>[]> {
  const all = (await (await fetch(`${IDENTITY}/__fake/traces`)).json()) as { reads: { read: string; query: Record<string, string> }[] };
  return all.reads.filter((r) => r.read === read).map((r) => r.query);
}
const lastRead = async (read: TraceReadName) => (await reads(read)).at(-1);

/** Until the page has its first answers and reacts to the person: its streamed copy has replaced the loading one. */
const ready = (page: Page) =>
  page.waitForFunction(() => {
    const heads = document.querySelectorAll(".trx-head");
    return heads.length === 1 && !heads[0].closest("[inert]") && Object.keys(heads[0]).some((k) => k.startsWith("__reactProps"));
  });
/** Opens an explorer link and waits until it is ready. */
async function open(page: Page, query: string) {
  await page.goto(`${PAGE}?${query}`);
  await ready(page);
}

async function signIn(page: Page, next = `${PAGE}?env=all`, options: Record<string, unknown> = {}) {
  const { code } = (await (await post("/__fake/handoff", { next, ...options, wait: undefined })).json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`, { waitUntil: "commit" });
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname, { waitUntil: "commit" });
  if (options.wait !== false && new URL(next, "http://x").pathname === PAGE) await ready(page);
}

const table = (page: Page, name = "Stored traces") => page.getByRole("table", { name });
const names = (page: Page) => table(page).locator("tbody .trx-link");
const spanNames = (page: Page) => table(page, "Stored spans").locator("tbody .trx-link");
const chips = (page: Page) => page.getByRole("list", { name: "Active filters" }).getByRole("listitem");
const footer = (page: Page) => page.locator(".trx-foot");
const chart = (page: Page, of = "Traces") => page.getByRole("region", { name: `${of} over time` });
const level = (page: Page, name: string) => chart(page).getByRole("group", { name: "Filter by level" }).getByRole("button", { name });
const refresh = (page: Page) => page.getByRole("button", { name: "Refresh traces" });
/** In the filter row; the sidebar has one too. */
const timeRange = (page: Page, name = "") => page.getByRole("group", { name: "Page filters" }).getByRole("button", { name: `Time range: ${name}` });
const app = (page: Page, name: string) => page.getByRole("button", { name: `App: ${name}` });
const box = (page: Page) => page.locator(".ps-box");
const drawer = (page: Page) => page.getByRole("dialog", { name: "Trace details" });
const bar = (page: Page) => page.getByRole("combobox", { name: "Filter traces" });
const typing = (page: Page, field: string) => page.getByRole("combobox", { name: `Value for ${field}` });
const fields = (page: Page) => page.getByRole("listbox", { name: "Fields" });
const values = (page: Page, field: string) => page.getByRole("listbox", { name: `${field} values` }).getByRole("option");
/** A filter in force, whose button opens its values: `Outcome = Failed`. */
const chip = (page: Page, field: string, op: string, value: string) => page.getByRole("button", { name: new RegExp(`^Change filter: ${field}\\s*${op}\\s*${value.replace(/[{}/]/g, "\\$&")}$`) });
const remove = (page: Page, field: string) => page.getByRole("button", { name: new RegExp(`^Remove filter: ${field} `) });
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const expectParams = (page: Page, want: Record<string, string>) => expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toEqual(want);
const toEnd = (page: Page) => page.locator(".trx-scroll").evaluate((el) => el.scrollTo(0, el.scrollHeight));

async function openField(page: Page, field: string) {
  // The bar closes its menu a moment after it lost the focus, also when it has it again by then.
  await page.waitForTimeout(200);
  await bar(page).focus();
  // The bar keeps the focus after a pick, with its menu closed.
  if (!(await fields(page).isVisible())) await page.keyboard.press("ArrowDown");
  await fields(page).getByRole("option", { name: new RegExp(`^${field}`) }).click();
}
async function pick(page: Page, field: string, value: string | RegExp) {
  await openField(page, field);
  await values(page, field).filter({ hasText: value }).first().click();
}
async function type(page: Page, field: string, text: string) {
  await openField(page, field);
  await typing(page, field).fill(text);
  await page.keyboard.press("Enter");
}
/** Live adds a read every 10 seconds, which a test that counts or delays reads does not want. */
async function pauseLive(page: Page) {
  await page.getByRole("button", { name: "Live" }).click();
  await expect(page.getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "false");
}
async function pickRange(page: Page, name: string) {
  await timeRange(page).click();
  await page.getByRole("radio", { name }).click();
}

const ALL_NAMES = ["POST /v1/charges", "GET /v1/customers/{id}", "send-invoices", "poll queue", "POST /v1/refunds"];

test.beforeEach(async () => {
  await seed({ rows: ROWS });
  await post("/__fake/apps", { apps: [{ id: SHOP, slug: "shop", name: "Shop" }, { id: BILLING, slug: "billing", name: "Billing" }] });
});
// Every spec shares one fake server: put back what this one changed.
test.afterEach(async () => {
  await seed({});
  await post("/__fake/apps", { apps: [] });
  await post("/__fake/requests", { project: "shop", rows: null });
  await post("/__fake/traffic", { project: "shop", envs: {} });
  await post("/__fake/facets-down", { project: "shop", down: false });
});

test("1. the sidebar has Traces as an area, with its Explorer and Dependencies", async ({ page }) => {
  await signIn(page, "/project/shop/traffic?env=all");
  const nav = page.getByRole("navigation", { name: "Pages" });
  await nav.getByRole("button", { name: "Traces", exact: true }).click();
  await nav.getByRole("link", { name: "Explorer", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Traces" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Explorer", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(nav.getByRole("link", { name: "Dependencies", exact: true })).toBeVisible();
});

test("2. a slow first load shows the frame with loading rows, then the traces", async ({ page }) => {
  const shapes: string[][] = [];
  page.on("request", (q) => q.url().includes("/traces/shapes?") && shapes.push(new URL(q.url()).searchParams.getAll("trace_id")));
  await seed({ rows: ROWS, delay_ms: { list: 2500 } });
  await signIn(page, `${PAGE}?env=all&kind=request`, { wait: false });
  await expect(footer(page)).toHaveText("Loading traces…");
  await expect(page.getByRole("heading", { level: 1, name: "Traces" })).toBeVisible();
  await expect(chip(page, "Type", "=", "Request")).toBeVisible();
  await expect(page.locator(".trx-table .trx-bone").first()).toBeVisible();

  await expect(names(page)).toHaveText(["POST /v1/charges", "GET /v1/customers/{id}", "POST /v1/refunds"]);
  await expect(page.locator(".trx-bone")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "About traces: Stored traces only. Failed and slow requests are normally kept; the rest are a sample." })).toBeVisible();
  // Services waits in the Columns menu.
  await expect(table(page).getByRole("columnheader")).toHaveText(["Status class", /^Time \(.+\)$/, "ID", "Trace", "Timeline", "Spans", "Duration"]);
  const first = table(page).locator("tbody tr").first().getByRole("cell");
  await expect(first).toHaveText(["", /\d\d:\d\d:\d\d/, id(1).slice(0, 8), "POST /v1/charges500", /^/, "4", "2.41 s"]);
  await expect(first.nth(5)).toHaveAttribute("title", "1 of 4 spans failed");
  await expect(footer(page)).toHaveText("Showing 3 of 3 stored traces");
  // The small timelines are one read for the rows on screen.
  await expect.poll(() => shapes[0]).toEqual([id(1), id(2), id(5)]);
});

test("2c. the Columns menu shows and hides columns, and the browser remembers it", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  const column = (name: string) => table(page).getByRole("columnheader", { name });
  await expect(column("Services")).toHaveCount(0);
  await page.getByRole("button", { name: "Columns" }).click();
  const menu = page.getByRole("dialog", { name: "Columns" });
  await expect(menu.getByRole("checkbox", { name: "Trace" })).toBeDisabled();
  await menu.getByRole("checkbox", { name: "Services" }).check();
  await menu.getByRole("checkbox", { name: "Spans" }).uncheck();
  await expect(column("Services")).toBeVisible();
  await expect(column("Spans")).toHaveCount(0);
  await expect(table(page).locator("tbody tr").first().getByRole("cell").nth(4)).toHaveText("payments-apiledger");
  await page.reload();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(column("Services")).toBeVisible();
  await expect(column("Spans")).toHaveCount(0);
});

test("2b. on arrival a slow part holds up no other", async ({ page }) => {
  await signIn(page, "/project/shop/dependencies");
  await seed({ rows: ROWS, delay_ms: { timeline: 4000 } });
  await page.goto(`${PAGE}?env=all`, { waitUntil: "commit" });
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(chart(page)).toBeVisible();
  await expect(chart(page)).not.toContainText("5 traces");
  await expect(chart(page)).toContainText("5 traces · 40% failed · 2.41 s p95");

  await seed({ rows: ROWS, delay_ms: { list: 4000 } });
  await page.goto(`${PAGE}?env=all`, { waitUntil: "commit" });
  await expect(chart(page)).toContainText("5 traces");
  await expect(footer(page)).toHaveText("Loading traces…");
  await expect(names(page)).toHaveText(ALL_NAMES);
  // Each was read once: the browser used the server's answers.
  expect([(await reads("list")).length, (await reads("timeline")).length]).toEqual([1, 1]);
});

test("3. the time range, app and environment change the URL, the controls and every read", async ({ page }) => {
  await post("/__fake/requests", { project: "shop", rows: [], environments: ["production", "staging"] });
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(timeRange(page, "Last 24 hours")).toBeVisible();
  await pickRange(page, "Last 7 days");
  await expectParams(page, { range: "7d", env: "all" });
  await expect(names(page)).toHaveText([...ALL_NAMES, "GET /v1/invoices"]);
  await expect(timeRange(page, "Last 7 days")).toBeVisible();

  await app(page, "All apps").click();
  await page.getByRole("dialog", { name: "Apps" }).getByRole("link", { name: "Billing" }).click();
  await expect(app(page, "Billing")).toBeVisible();
  await expect(names(page)).toHaveText(["poll queue", "POST /v1/refunds"]);

  await page.getByRole("button", { name: "Environment: All environments" }).click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: "staging" }).click();
  await expect(names(page)).toHaveText(["POST /v1/refunds"]);
  await expectParams(page, { range: "7d", env: "staging", app: BILLING });
  // They are the page's scope, never filters of the bar.
  await expect(chips(page)).toHaveCount(0);
  expect(await lastRead("list")).toEqual({ range: "7d", env: "staging", app: BILLING, sort: "latest", limit: "50" });
  await expect.poll(() => lastRead("timeline")).toEqual({ range: "7d", env: "staging", app: BILLING });
  await expect.poll(() => lastRead("facets")).toMatchObject({ range: "7d", env: "staging", app: BILLING });

  // A length the API has no name for becomes a window, which has nothing newer to follow.
  await expect(page.getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "true");
  await pickRange(page, "Last 10 minutes");
  await expect.poll(() => param(page, "from")).toMatch(/Z$/);
  const span = Date.parse(param(page, "to") ?? "") - Date.parse(param(page, "from") ?? "");
  expect(span).toBe(600_000);
  await expect(page.getByRole("button", { name: "Live" })).toBeDisabled();
});

test("4. each filter adds a chip, is replaced by its next value, and can be removed", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const cases: [string, string, string, string, string[]][] = [
    ["Outcome", "Failed", "status", "error", ["POST /v1/charges", "poll queue"]],
    ["Outcome", "Succeeded", "status", "ok", ["GET /v1/customers/{id}", "send-invoices", "POST /v1/refunds"]],
    ["Duration", "At least 1 s", "min", "1000", ["POST /v1/charges", "send-invoices"]],
    ["Type", "Job", "kind", "job", ["send-invoices"]],
    ["Type", "Not attributed", "kind", "unattributed", ["poll queue"]],
    ["Dependency", "Cache", "dep", "cache", ["GET /v1/customers/{id}"]],
    ["Dependency", "Database", "dep", "db", ["POST /v1/charges"]],
    ["Span kind", "Client", "span_kind", "client", ["GET /v1/customers/{id}"]],
    ["Span kind", "Database", "span_kind", "db", ["POST /v1/charges"]],
    ["Span kind", "HTTP", "span_kind", "http", ["POST /v1/charges"]],
  ];
  for (const [field, value, key, stored, rows] of cases) {
    await pick(page, field, value);
    await expect(chips(page)).toHaveCount(1);
    await expect(chips(page)).toContainText(field);
    await expectParams(page, { env: "all", [key]: stored });
    await expect(names(page)).toHaveText(rows);
    // The next value of the same field replaces this one; another field starts without it.
    const next = cases[cases.findIndex((c) => c[0] === field && c[1] === value) + 1];
    if (next?.[0] === field) continue;
    await remove(page, field).click();
    await expect(chips(page)).toHaveCount(0);
    await expectParams(page, { env: "all" });
    await expect(names(page)).toHaveText(ALL_NAMES);
  }
  // A service and a span's name are typed.
  await type(page, "Span service", "worker");
  await expectParams(page, { env: "all", service: "worker" });
  await expect(names(page)).toHaveText(["send-invoices", "poll queue"]);
  await type(page, "Span name", "PUBLISH");
  await expectParams(page, { env: "all", service: "worker", name: "PUBLISH" });
  await expect(chip(page, "Span name", "contains", "PUBLISH")).toBeVisible();
  await expect(names(page)).toHaveText(["send-invoices"]);
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expectParams(page, { env: "all" });
  // A chip opens its own values.
  await pick(page, "Outcome", "Failed");
  await chip(page, "Outcome", "=", "Failed").click();
  await values(page, "Outcome").filter({ hasText: "Succeeded" }).click();
  await expectParams(page, { env: "all", status: "ok" });
});

test("5. endpoints and consumers load when their field opens, without counts, and can be searched", async ({ page }) => {
  const ep = (method: string, path: string, requests: number, app_id: string, extra = {}) => ({ method, path, requests, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 1, p95_ms: 1, app_id, ...extra });
  const endpoints = [ep("GET", "/v1/customers/{id}", 90, SHOP), ep("POST", "/v1/charges", 60, SHOP), ep("POST", "/v1/charges", 50, BILLING), ep("GET", "/idle", 0, SHOP, { discovered_only: true })];
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints } } });
  const row = (n: number, consumer_id: string, consumer_name: string) => ({ id: `r${n}`, timestamp: minutesAgo(n), method: "GET", path: "/", status_code: 200, response_time_ms: 1, environment: "production", consumer_id, consumer_name, app_id: SHOP });
  await post("/__fake/requests", { project: "shop", rows: [row(1, "acme", "Acme Inc"), row(2, "acme", "Acme Inc"), row(3, "globex", "")] });
  await signIn(page);

  await openField(page, "Endpoint");
  await expect(values(page, "Endpoint")).toHaveText(["POST /v1/charges", "GET /v1/customers/{id}"]);
  await typing(page, "Endpoint").fill("CUST");
  await expect(values(page, "Endpoint")).toHaveText(["GET /v1/customers/{id}"]);
  await typing(page, "Endpoint").fill("nothing");
  await expect(page.getByText("Nothing matches “nothing”.")).toBeVisible();
  await typing(page, "Endpoint").fill("charges");
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "all", method: "POST", path: "/v1/charges" });
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await remove(page, "Endpoint").click();

  // A route stored without a leading slash filters too, and a list the API cut short says so.
  await seed({ rows: [...ROWS, { ...CUSTOMER, trace_id: id(8), path: "api/orders/{id}" }] });
  const busy = Array.from({ length: 499 }, (_, i) => ep("GET", `/busy/${i}`, 1000 - i, SHOP));
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints: [...busy, ep("GET", "api/orders/{id}", 5, SHOP)] } } });
  await openField(page, "Endpoint");
  await expect(page.getByText("Only the 500 busiest endpoints are listed.")).toBeVisible();
  await typing(page, "Endpoint").fill("nothing");
  await expect(values(page, "Endpoint")).toHaveCount(0);
  await expect(page.getByText("Only the 500 busiest endpoints are listed.")).toBeVisible();
  await typing(page, "Endpoint").fill("orders");
  await page.keyboard.press("Enter");
  await expect(chip(page, "Endpoint", "=", "GET api/orders/{id}")).toBeVisible();
  await expect(names(page)).toHaveText(["GET api/orders/{id}"]);
  await remove(page, "Endpoint").click();
  await seed({ rows: ROWS });

  await openField(page, "Consumer");
  await expect(values(page, "Consumer")).toHaveText(["Acme Inc", "globex"]);
  await typing(page, "Consumer").fill("glo");
  await expect(values(page, "Consumer")).toHaveText(["globex"]);
  await values(page, "Consumer").first().click();
  await expectParams(page, { env: "all", consumer: "globex" });
  await expect(names(page)).toHaveText(["GET /v1/customers/{id}"]);

  await post("/__fake/facets-down", { project: "shop", down: true });
  await chip(page, "Consumer", "=", "globex").click();
  await expect(page.getByText("Couldn’t load consumers.")).toBeVisible();
});

test("6. the chart filters by its levels, and by a range of its bars", async ({ page }) => {
  await signIn(page);
  await expect(chart(page)).toContainText("5 traces");
  await expect(level(page, "OK")).toHaveText("OK3");
  await expect(level(page, "Failed")).toHaveText("Failed2");
  await level(page, "Failed").click();
  await expectParams(page, { env: "all", status: "error" });
  await expect(level(page, "Failed")).toHaveAttribute("aria-pressed", "true");
  await expect(chip(page, "Outcome", "=", "Failed")).toBeVisible();
  await expect(names(page)).toHaveText(["POST /v1/charges", "poll queue"]);
  // The chart's own read never carries the outcome, so both levels keep their counts.
  await expect(level(page, "OK")).toHaveText("OK3");
  expect(await lastRead("timeline")).toEqual({ range: "24h" });
  await level(page, "Failed").click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(ALL_NAMES);

  // The first and the last bars of a week: only the last ones hold a trace of today.
  await open(page, "env=all&range=7d");
  await expect(names(page)).toHaveText([...ALL_NAMES, "GET /v1/invoices"]);
  await expect(chart(page)).toContainText("6 traces");
  const plot = chart(page).getByRole("group", { name: /^Traces over time: 6 traces/ });
  const area = await plot.boundingBox();
  if (!area) throw new Error("the plot has no box");
  await page.mouse.move(area.x + area.width * 0.9, area.y + 30);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width - 2, area.y + 30, { steps: 4 });
  await page.mouse.up();
  await page.getByRole("menuitem", { name: "Filter traces to selected range" }).click();
  await expect.poll(() => param(page, "from")).toMatch(/Z$/);
  await expect(names(page)).toHaveText(ALL_NAMES);
  expect(await lastRead("list")).toMatchObject({ from: param(page, "from"), to: param(page, "to") });
  await page.goBack();
  await expect(names(page)).toHaveText([...ALL_NAMES, "GET /v1/invoices"]);
});

test("7. Duration and Time order the list", async ({ page }) => {
  await signIn(page);
  const header = (name: RegExp) => table(page).getByRole("columnheader", { name });
  await expect(header(/^Time \(/)).toHaveAttribute("aria-sort", "descending");
  await header(/^Duration/).getByRole("button").click();
  await expect(names(page)).toHaveText(["POST /v1/charges", "send-invoices", "GET /v1/customers/{id}", "POST /v1/refunds", "poll queue"]);
  await expect(header(/^Duration/)).toHaveAttribute("aria-sort", "descending");
  await expect(header(/^Time \(/)).not.toHaveAttribute("aria-sort", /./);
  await expectParams(page, { env: "all", sort: "slowest" });
  await header(/^Time \(/).getByRole("button").click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expectParams(page, { env: "all" });
});

test("8. the next rows load at the end of the list, each once, and survive a failure", async ({ page }) => {
  const rows = many(120);
  await seed({ rows });
  await signIn(page);
  await expect(footer(page)).toContainText("Showing 50 of 120 stored traces");
  await seed({ rows, fail: ["more"] });
  await toEnd(page);
  const again = footer(page).getByRole("button", { name: "Couldn’t load more. Try again" });
  await expect(again).toBeVisible();
  await expect(names(page)).toHaveCount(50);

  // The third trace now sorts after the fiftieth, so the next page holds it again.
  const moved = rows.map((r, i) => (i === 2 ? { ...r, start: new Date(Date.parse(rows[49].start as string) - 500).toISOString() } : r));
  await seed({ rows: moved });
  await again.click();
  await expect(footer(page)).toContainText("Showing 99 of 120 stored traces");
  await toEnd(page);
  await expect(footer(page)).toHaveText("Showing 120 of 120 stored traces");
  expect(new Set(await names(page).allTextContents()).size).toBe(120);
  // Nothing is left to read, so the end of the list asks for no more.
  await toEnd(page);
  await page.waitForTimeout(500);
  expect(await reads("more")).toHaveLength(2);
});

test("9. the Spans view lists the stored spans of the same filters, and Traces brings the rest back", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&min=5&kind=request&dep=db`);
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  const views = page.getByRole("navigation", { name: "Rows" });
  await views.getByRole("link", { name: "Spans" }).click();
  await page.waitForURL((url) => url.pathname === SPANS);
  await expect(spanNames(page)).toHaveText(["SELECT payment_methods", "SELECT payment_methods"]);
  await expect(footer(page)).toHaveText("Showing 2 of 2 stored spans");
  await expect(chart(page, "Spans")).toContainText("2 spans · 0% failed");
  // A span has no type of its own: the filter waits in the URL for the other view.
  await expect(chips(page)).toHaveCount(2);
  expect(param(page, "kind")).toBe("request");
  expect(await lastRead("spans")).toEqual({ range: "24h", dep_kind: "db", min_duration_ms: "5", sort: "latest", limit: "50" });
  await table(page, "Stored spans").getByRole("button", { name: "Duration" }).click();
  await expect(table(page, "Stored spans").locator("tbody tr").getByRole("cell").last()).toHaveText("20 ms");
  const cells = table(page, "Stored spans").locator("tbody tr").first().getByRole("cell");
  await expect(cells).toHaveText(["", /\d\d:\d\d:\d\d/, id(1).slice(0, 8), "SELECT payment_methods", "payments-api", "POST /v1/charges", "412 ms"]);

  // A row opens its trace at that span.
  await spanNames(page).first().click();
  await expect(drawer(page)).toBeVisible();
  expect([param(page, "trace"), param(page, "span")]).toEqual([id(1), "00000000000000a1"]);
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);

  await type(page, "Span name", "nowhere");
  await expect(box(page)).toContainText("No stored spans match");
  await remove(page, "Span name").click();
  await expect(spanNames(page)).toHaveCount(2);
  await views.getByRole("link", { name: "Traces" }).click();
  await page.waitForURL((url) => url.pathname === PAGE);
  await expect(chips(page)).toHaveCount(3);
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
});

test("10. Refresh brings new traces and keeps the filters", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&kind=job`);
  await expect(names(page)).toHaveText(["send-invoices"]);
  await seed({ rows: [...ROWS, { ...JOB, trace_id: id(7), start: minutesAgo(1), job_name: "close-month" }], delay_ms: { list: 800 } });
  await refresh(page).click();
  await expect(refresh(page)).toHaveAttribute("aria-busy", "true");
  await expect(names(page)).toHaveText(["send-invoices"]);
  await expect(names(page)).toHaveText(["close-month", "send-invoices"]);
  await expect(refresh(page)).not.toHaveAttribute("aria-busy", /./);
  await expectParams(page, { env: "all", kind: "job" });

  // No next page is asked for while the list is being replaced: it would not follow the new one.
  const rows = many(60);
  await seed({ rows });
  await open(page, "env=all");
  await expect(footer(page)).toContainText("Showing 50 of 60 stored traces");
  await seed({ rows: [{ ...JOB, trace_id: id(8), start: minutesAgo(0), job_name: "newest" }, ...rows], delay_ms: { list: 1000 } });
  await refresh(page).click();
  await toEnd(page);
  await page.waitForTimeout(500);
  expect(await reads("more")).toEqual([]);
  await expect(names(page).first()).toHaveText("newest");
  await toEnd(page);
  await expect(footer(page)).toHaveText("Showing 61 of 61 stored traces");

  // The list fails and is tried again while the refreshed chart is still on its way.
  await seed({ rows, fail: ["list"], delay_ms: { timeline: 1500 } });
  await refresh(page).click();
  await expect(page.getByText("Couldn’t load traces")).toBeVisible();
  await seed({ rows });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(footer(page)).toContainText("Showing 50 of 60 stored traces");
  await expect(refresh(page)).not.toHaveAttribute("aria-busy", /./);
});

test("10b. Live reads the newest traces by itself, until it is paused", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  const newest = { ...JOB, trace_id: id(7), start: minutesAgo(0), job_name: "close-month" };
  await seed({ rows: [newest, ...ROWS] });
  await expect(names(page)).toHaveText(["close-month", ...ALL_NAMES], { timeout: 13_000 });
  await page.getByRole("button", { name: "Live" }).click();
  await expect(page.getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "false");
  await seed({ rows: ROWS });
  await page.waitForTimeout(11_500);
  expect(await reads("list")).toEqual([]);
  await expect(names(page).first()).toHaveText("close-month");
});

test("10c. the Spans view keeps its rows while Refresh reads them again", async ({ page }) => {
  await signIn(page, `${SPANS}?env=all&dep=db`);
  await expect(spanNames(page)).toHaveText(["SELECT payment_methods", "SELECT payment_methods"]);
  await expect(chart(page, "Spans")).toContainText("2 spans");
  await pauseLive(page);
  const newest = { ...JOB, trace_id: id(7), start: minutesAgo(0), stored_spans: [{ name: "SELECT months", kind: "db", duration_ms: 7, dep_kind: "db" }] };
  await seed({ rows: [newest, ...ROWS], delay_ms: { spans: 1500, spanTimeline: 1500 } });
  await refresh(page).click();
  await expect(refresh(page)).toHaveAttribute("aria-busy", "true");
  await expect.poll(async () => (await reads("spans")).length).toBe(1);
  // Looked at once, not waited for: nothing may have gone meanwhile.
  expect([await spanNames(page).count(), await page.locator(".trx-bone").count()]).toEqual([2, 0]);
  expect(await chart(page, "Spans").textContent()).toContain("2 spans");
  await expect(spanNames(page)).toHaveText(["SELECT months", "SELECT payment_methods", "SELECT payment_methods"]);
  await expect(chart(page, "Spans")).toContainText("3 spans");
  await expect(refresh(page)).not.toHaveAttribute("aria-busy", /./);

  // A refresh that fails says so, and Try again repairs it.
  await seed({ rows: ROWS, fail: ["spans"] });
  await refresh(page).click();
  await expect(box(page)).toContainText("Couldn’t load spans");
  await expect(refresh(page)).not.toHaveAttribute("aria-busy", /./);
  await seed({ rows: ROWS });
  await box(page).getByRole("button", { name: "Try again" }).click();
  await expect(spanNames(page)).toHaveCount(2);
});

test("10d. Live brings new spans, and leaves the rows read further down alone", async ({ page }) => {
  test.setTimeout(60_000);
  const rows = many(120);
  await seed({ rows });
  await signIn(page, `${SPANS}?env=all`);
  await expect(footer(page)).toHaveText("Showing 50 of 120 stored spans");
  const newest = { ...JOB, trace_id: id(7), start: minutesAgo(0) };
  await seed({ rows: [newest, ...rows], delay_ms: { spans: 1000 } });
  await expect.poll(async () => (await reads("spans")).length, { timeout: 13_000 }).toBe(1);
  expect([await spanNames(page).count(), await page.locator(".trx-bone").count()]).toEqual([50, 0]);
  await expect(spanNames(page).first()).toHaveText("publish invoices");

  await seed({ rows: [newest, ...rows] });
  await toEnd(page);
  await expect(footer(page)).toHaveText("Showing 100 of 121 stored spans");
  await seed({ rows });
  await page.waitForTimeout(11_500);
  expect(await reads("spans")).toEqual([]);
  await expect(spanNames(page)).toHaveCount(100);
});

test("10e. a next page of spans that a refresh overtakes is not added to the new list", async ({ page }) => {
  const rows = many(60);
  await seed({ rows });
  await signIn(page, `${SPANS}?env=all`);
  await expect(footer(page)).toHaveText("Showing 50 of 60 stored spans");
  await pauseLive(page);
  await seed({ rows, delay_ms: { spans: 1500 } });
  await toEnd(page);
  await expect.poll(async () => (await reads("spans")).length).toBe(1);
  await seed({ rows: [{ ...JOB, trace_id: id(7), start: minutesAgo(0) }, ...rows], delay_ms: { spans: 2500 } });
  await refresh(page).click();
  await page.waitForTimeout(2000);
  expect(await spanNames(page).count()).toBe(50);
  await expect(spanNames(page).first()).toHaveText("publish invoices");
  await toEnd(page);
  await expect(footer(page)).toHaveText("Showing 61 of 61 stored spans");
});

test("11. nothing stored and nothing matching each say so", async ({ page }) => {
  await seed({});
  await signIn(page);
  await expect(box(page)).toContainText("No traces stored yet");
  // Older traces may still be kept, so the time range and filters stay.
  await expect(page.getByRole("toolbar", { name: "Filters" })).toBeVisible();
  // The SDK tracing guide on the configured docs site, in a new tab.
  const setup = box(page).getByRole("link", { name: "Set up tracing" });
  await expect(setup).toHaveAttribute("href", "https://docs.apilens.ai/sdk-reference/tracing");
  await expect(setup).toHaveAttribute("target", "_blank");
  await expect(setup).toHaveAttribute("rel", "noreferrer");

  // Something is stored, but not in the last 24 hours.
  await seed({ rows: [OLD] });
  await open(page, `env=staging`);
  await expect(box(page)).toContainText("No stored traces match");
  await box(page).getByRole("button", { name: "Show the last 7 days" }).click();
  await expectParams(page, { range: "7d", env: "all" });
  await expect(names(page)).toHaveText(["GET /v1/invoices"]);

  await open(page, `env=production&kind=job&app=${SHOP}&sort=slowest`);
  await expect(box(page)).toContainText("No stored traces match");
  await expect(chart(page)).toHaveCount(0);
  await box(page).getByRole("button", { name: "Clear filters" }).click();
  await expectParams(page, { env: "production", sort: "slowest" });

  await page.goto(`${SPANS}?env=all&name=nowhere`);
  await expect(box(page)).toContainText("No stored spans match");
  await box(page).getByRole("button", { name: "Show the last 7 days" }).click();
  await expectParams(page, { range: "7d", env: "all", name: "nowhere" });
});

test("11b. a filter of a link that cannot be read is named", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&status=broken&method=GET`);
  await expect(page.getByText("Left out of this link because it can’t be read: method=GET, status=broken.")).toBeVisible();
  await expect(names(page)).toHaveText(ALL_NAMES);
});

test("12. a failed read shows its own error, and can be repaired", async ({ page }) => {
  await seed({ rows: ROWS, fail: ["list"] });
  await signIn(page);
  await expect(box(page)).toContainText("Couldn’t load traces");
  await expect(chart(page)).toContainText("5 traces");
  await seed({ rows: ROWS });
  await box(page).getByRole("button", { name: "Try again" }).click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  expect(await reads("timeline")).toEqual([]);

  await seed({ rows: ROWS, fail: ["timeline"] });
  await open(page, `env=all`);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(page.getByText("Couldn’t load the chart just now. The traces below still work.")).toBeVisible();
  await seed({ rows: ROWS });
  await refresh(page).click();
  await expect(chart(page)).toContainText("5 traces");

  await seed({ rows: ROWS, fail: ["list", "timeline"] });
  await open(page, `env=all`);
  await expect(box(page)).toContainText("Couldn’t load traces");
  await expect(page.getByText("Couldn’t load the chart just now.")).toHaveCount(0);
  await seed({ rows: ROWS });
  await box(page).getByRole("button", { name: "Try again" }).click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(chart(page)).toContainText("5 traces");

  await seed({ rows: ROWS, fail: ["spans"] });
  await page.goto(`${SPANS}?env=all&name=payment`);
  await expect(box(page)).toContainText("Couldn’t load spans");
  await seed({ rows: ROWS });
  await box(page).getByRole("button", { name: "Try again" }).click();
  await expect(spanNames(page)).toHaveText(["SELECT payment_methods", "SELECT payment_methods"]);

  // The panel's counts fail on their own; the rows still work.
  await seed({ rows: ROWS, fail: ["facets"] });
  await open(page, "env=all");
  await expect(names(page)).toHaveText(ALL_NAMES);
  const panel = page.getByRole("region", { name: "Filters", exact: true });
  await expect(panel.getByText("Couldn’t load the counts.")).toHaveCount(3);
  await seed({ rows: ROWS });
  await panel.getByRole("button", { name: "Retry" }).first().click();
  await expect(panel.getByRole("list", { name: "Status values" }).getByRole("listitem")).toHaveCount(2);

  // Without the project's apps, an app in the URL is still shown and can be let go.
  await seed({ rows: ROWS, apps_down: true });
  await open(page, `env=all&app=${BILLING}`);
  await expect(names(page)).toHaveText(["poll queue", "POST /v1/refunds"]);
  await app(page, "Unknown app").click();
  await page.getByRole("link", { name: "Show all apps" }).click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  // The select stays, so the row keeps its shape; its menu says the apps couldn't be read.
  await app(page, "All apps").click();
  await expect(page.getByText("Couldn’t load the apps.")).toBeVisible();
});

test("13. a row opens its trace over the list, a new tab opens its page, and a malformed id is not found", async ({ page, context }) => {
  await signIn(page);
  // Anywhere on the row opens it.
  const spans = await table(page).locator("tbody tr").first().getByRole("cell").nth(5).boundingBox();
  if (!spans) throw new Error("the Spans cell has no box");
  await page.mouse.click(spans.x + spans.width / 2, spans.y + spans.height / 2);
  await expect(drawer(page).getByRole("heading", { level: 2, name: unnamed(id(1)) })).toBeVisible();
  await expectParams(page, { env: "all", trace: id(1), start: CHARGE.start as string });
  await expect(table(page).locator('tbody tr[aria-selected="true"]')).toContainText("/v1/charges");
  // Previous and next walk the rows, by button and by key.
  await expect(drawer(page).getByRole("button", { name: "Previous trace" })).toBeDisabled();
  await drawer(page).getByRole("button", { name: "Next trace" }).press("Enter");
  const shows = async (n: number) => {
    await expect(drawer(page).getByRole("heading", { level: 2, name: unnamed(id(n)) })).toBeVisible();
    expect(param(page, "trace")).toBe(id(n));
  };
  await shows(2);
  await page.keyboard.press("j");
  await shows(3);
  await page.keyboard.press("k");
  await shows(2);
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expectParams(page, { env: "all" });

  const opened = context.waitForEvent("page");
  await names(page).first().click({ modifiers: ["ControlOrMeta"] });
  const tab = await opened;
  await tab.waitForURL((url) => url.pathname === `${PAGE}/${id(1)}`);
  expect(param(tab, "start")).toBe(CHARGE.start);
  await expect(tab.getByRole("heading", { level: 1, name: unnamed(id(1)) })).toBeVisible();
  await expect(drawer(page)).toHaveCount(0);

  for (const bad of ["nope", id(1).slice(1), `${id(1)}0`, "Z".repeat(32)]) expect((await page.goto(`${PAGE}/${bad}`))?.status(), bad).toBe(404);
});

test("14. a link, a reload and Back show the same view", async ({ page }) => {
  const link = `${PAGE}?range=7d&env=production&status=ok&sort=slowest`;
  await signIn(page, link);
  const first = ["send-invoices", "GET /v1/customers/{id}", "GET /v1/invoices"];
  await expect(names(page)).toHaveText(first);
  await page.reload();
  await expect(names(page)).toHaveText(first);
  await expect(chips(page)).toHaveCount(1);

  await pick(page, "Type", "Request");
  await expect(names(page)).toHaveText(first.slice(1));
  await pick(page, "Duration", "At least 500 ms");
  await expect(names(page)).toHaveText(first.slice(1, 2));
  await page.goBack();
  await expect(names(page)).toHaveText(first.slice(1));
  await expect(chips(page)).toHaveCount(2);
  await page.goBack();
  await expect(names(page)).toHaveText(first);
  expect(page.url()).toContain(link);

  // Back closes a trace opened from the list, and leaves the list as it was; its link opens both.
  await names(page).first().click();
  await expect(drawer(page)).toBeVisible();
  const both = page.url();
  await page.goBack();
  await expect(drawer(page)).toHaveCount(0);
  expect(page.url()).toContain(link);
  await page.goto(both);
  await expect(drawer(page)).toBeVisible();
  await expect(names(page)).toHaveText(first);
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);

  // Back from another page reads the view again, so it is not the list of the first visit.
  const nav = page.getByRole("navigation", { name: "Pages" });
  const leave = async () => {
    await nav.getByRole("link", { name: "Dependencies", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/project/shop/dependencies");
  };
  await leave();
  await seed({ rows: [...ROWS, { ...JOB, trace_id: id(9), duration_ms: 1300, job_name: "close-month" }] });
  await page.goBack();
  await expect(names(page)).toHaveText(["close-month", ...first]);
  expect(page.url()).toContain(link);

  // The same for an answer that came when the browser had already read the view.
  await open(page, "env=all");
  await pick(page, "Type", "Job");
  await expect(names(page)).toHaveText(["send-invoices", "close-month"]);
  await remove(page, "Type").click();
  await expect(names(page)).toHaveCount(6);
  await seed({ rows: ROWS });
  await nav.getByRole("link", { name: "Explorer", exact: true }).click();
  await expect.poll(async () => (await reads("list")).length).toBeGreaterThan(0);
  await leave();
  await seed({ rows: [LOOSE] });
  await page.goBack();
  await expect(names(page)).toHaveText(["poll queue"]);
});

test("15. a slow answer does not replace a newer filter's", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await seed({ rows: ROWS, delay_ms: { list: 1500, timeline: 1500 } });
  await pick(page, "Type", "Job");
  await expect.poll(async () => (await reads("list")).length).toBe(1);
  await expect(footer(page)).toHaveText("Loading traces…");
  await seed({ rows: ROWS });
  await pick(page, "Type", "Request");
  const requests = ["POST /v1/charges", "GET /v1/customers/{id}", "POST /v1/refunds"];
  await expect(names(page)).toHaveText(requests);
  await page.waitForTimeout(1800);
  await expect(names(page)).toHaveText(requests);
  await expect(chart(page)).toContainText("3 traces");
});

test("16. the keyboard adds, changes and removes a filter, picks bars, orders the list and opens a row", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await page.keyboard.press("/");
  await expect(bar(page)).toBeFocused();
  // Into Outcome's values and back again, then a field found by typing.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(values(page, "Outcome")).toHaveCount(2);
  await page.keyboard.press("Backspace");
  await expect(values(page, "Outcome")).toHaveCount(0);
  await page.keyboard.type("typ");
  await page.keyboard.press("Enter");
  await expect(values(page, "Type").first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "all", kind: "request" });
  await expect(bar(page)).toBeFocused();
  await expect(chips(page)).toHaveCount(1);
  // Backspace in the empty bar selects the last filter, and again removes it; Esc lets go of it.
  await page.keyboard.press("Backspace");
  await expect(page.locator(".exp-pill.is-hl")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".exp-pill.is-hl")).toHaveCount(0);
  await expect(chips(page)).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(ALL_NAMES);
  await page.keyboard.press("ArrowDown");
  await expect(fields(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(fields(page)).toHaveCount(0);

  // The last hour of the day's chart, a quarter of an hour a bar.
  await expect(chart(page)).toContainText("5 traces");
  await chart(page).getByRole("group", { name: /^Traces over time:/ }).focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Filter traces to selected range" })).toBeFocused();
  // Not Enter: the plot around the menu takes that key, here as in Explore.
  await page.keyboard.press("Space");
  await expect.poll(() => param(page, "from")).toMatch(/Z$/);
  await expect(names(page)).toHaveText(ALL_NAMES);

  await table(page).getByRole("button", { name: "Duration" }).focus();
  await page.keyboard.press("Enter");
  await expect(table(page).getByRole("columnheader", { name: "Duration" })).toHaveAttribute("aria-sort", "descending");
  await expect(names(page).nth(1)).toHaveText("send-invoices");
  await names(page).first().focus();
  await page.keyboard.press("Enter");
  await expect(drawer(page)).toBeVisible();
  expect(param(page, "trace")).toBe(id(1));
});

test("17. a path and a span name with HTML in them are text", async ({ page }) => {
  const html = '<img src=x onerror="window.hacked=1">';
  await seed({ rows: [{ ...CHARGE, path: `/${html}`, services: [html], stored_spans: [{ name: html, duration_ms: 5, dep_kind: "db" }] }] });
  await signIn(page);
  await expect(names(page)).toHaveText([`POST /${html}`]);
  await type(page, "Span name", "<img");
  await expect(chip(page, "Span name", "contains", "<img")).toBeVisible();
  await page.getByRole("navigation", { name: "Rows" }).getByRole("link", { name: "Spans" }).click();
  await expect(spanNames(page)).toHaveText([html]);
  expect(await page.locator(".trx img").count()).toBe(0);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test("18. no serious accessibility problem in the list, menu, spans and states, light and dark", async ({ page }) => {
  test.setTimeout(120_000);
  const check = async (what: string, ready: Locator) => {
    await expect(ready).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`);
    // Known: the Live button, Explore's too, shows "Paused" and is still named "Live".
    expect(bad.filter((b) => b !== "label-content-name-mismatch: .exr-live"), what).toEqual([]);
  };
  await signIn(page);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await seed({ rows: ROWS });
    await open(page, `env=all&min=500`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(chart(page)).toContainText("3 traces");
    await check(`${theme} list`, names(page).first());
    await openField(page, "Outcome");
    await check(`${theme} menu`, values(page, "Outcome").first());
    await page.goto(`${SPANS}?env=all&name=payment`);
    await check(`${theme} spans`, spanNames(page).first());
    await page.goto(`${SPANS}?env=all&name=nowhere`);
    await check(`${theme} no span match`, page.getByText("No stored spans match"));
    await open(page, `env=all&min=60000&kind=job`);
    await check(`${theme} no match with filters`, page.getByRole("button", { name: "Clear filters" }));
    await open(page, `range=1h&env=staging&from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z`);
    await check(`${theme} no match without filters`, page.getByRole("button", { name: "Show the last 7 days" }));
    await seed({ rows: ROWS, fail: ["spans", "spanTimeline"] });
    await page.goto(`${SPANS}?env=all`);
    await check(`${theme} spans failed`, page.getByText("Couldn’t load spans"));
    await seed({ rows: ROWS, fail: ["list", "timeline", "facets"] });
    await open(page, `env=all`);
    await check(`${theme} failed`, page.getByText("Couldn’t load traces"));
    await seed({ rows: ROWS, fail: ["timeline"] });
    await open(page, `env=all`);
    await check(`${theme} chart failed`, page.getByText("Couldn’t load the chart just now."));
    await seed({});
    await open(page, `env=all`);
    await check(`${theme} nothing yet`, page.getByText("No traces stored yet"));
    await seed({ rows: ROWS });
    await open(page, `env=all`);
    await expect(names(page).first()).toBeVisible();
    await seed({ rows: ROWS, delay_ms: { list: 6000, timeline: 6000 } });
    await table(page).getByRole("button", { name: "Duration" }).click();
    await check(`${theme} loading`, page.getByText("Loading traces…"));
  }
});

test("19. Traffic's app and environment selects keep their icons and counts, and still filter", async ({ page }) => {
  const row = (n: number, app_id: string, environment: string) => ({ id: `r${n}`, timestamp: minutesAgo(n), method: "GET", path: "/", status_code: 200, response_time_ms: 1, environment, consumer_id: "", consumer_name: "", app_id });
  await post("/__fake/requests", { project: "shop", rows: [row(1, SHOP, "production"), row(2, SHOP, "staging"), row(3, BILLING, "staging")], environments: ["production", "staging"] });
  await signIn(page, "/project/shop/traffic?env=all");
  const app = page.getByRole("button", { name: "App: All apps" });
  await expect(app.locator("svg")).toHaveCount(2);
  await app.click();
  const apps = page.getByRole("dialog", { name: "Apps" });
  await expect(apps.getByRole("listitem")).toHaveText(["Shop2", "Billing1"]);
  await apps.getByRole("link", { name: "Billing" }).click();
  await expect.poll(() => param(page, "app")).toBe(BILLING);
  const env = page.getByRole("button", { name: "Environment: All environments" });
  await expect(env.locator("svg")).toHaveCount(2);
  await env.click();
  const environments = page.getByRole("dialog", { name: "Environments" });
  // Every environment is listed, also those without a request of this app.
  await expect(environments.getByRole("listitem")).toHaveText(["staging1", "production0", "canary0", "preview0"]);
  await environments.getByRole("link", { name: "staging" }).click();
  await expect.poll(() => param(page, "env")).toBe("staging");
  await expect(page.getByRole("button", { name: "Environment: staging" })).toBeVisible();
});

test("20. a session that ends while the page is open leads to sign-in", async ({ page }) => {
  // Near its end from the start: the page still reads with it, a route handler must renew it first.
  await signIn(page, `${PAGE}?env=all`, { expires_in: 60, refreshable: false });
  // The sidebar's counts are such a read, right after the page is there.
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("reason") === "session_expired");
});

test("21. the environment is the default until one is picked, and then the remembered one", async ({ page }) => {
  await post("/__fake/requests", { project: "shop", rows: [], environments: ["production", "staging"] });
  const saved = () => page.evaluate(() => localStorage.getItem("apilens:env:shop"));
  const env = (name: string) => page.getByRole("button", { name: `Environment: ${name}` });
  const production = ALL_NAMES.slice(0, 4);
  await signIn(page, PAGE);
  await expect(names(page)).toHaveText(production);
  await pauseLive(page);
  await expect(env("production")).toBeVisible();
  await expectParams(page, { env: "production" });
  await pick(page, "Type", "Job");
  await expect(names(page)).toHaveText(["send-invoices"]);
  await page.goBack();
  await expect(names(page)).toHaveText(production);
  await expect(env("production")).toBeVisible();
  expect(await saved()).toBeNull();

  const pickStaging = async () => {
    await env("production").click();
    await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: "staging" }).click();
    await expect(names(page)).toHaveText(["POST /v1/refunds"]);
  };
  await pickStaging();
  expect(await saved()).toBe("staging");
  await page.goBack();
  await expect(env("production")).toBeVisible();
  await expect(names(page)).toHaveText(production);
  const asked = await reads("list");
  expect(asked.map((q) => q.env)).toEqual(["production", "production", "production", "staging", "production"]);
  await expect.poll(async () => (await reads("timeline")).map((q) => q.env)).toEqual(asked.map((q) => q.env));

  await pickStaging();
  await page.goto(PAGE);
  await expect(env("staging")).toBeVisible();
  await expect(names(page)).toHaveText(["POST /v1/refunds"]);
  await expectParams(page, { env: "staging" });
});

test("22. an expired access token is renewed without losing the address", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all`, { expires_in: 3 });
  await page.waitForTimeout(3500);
  const link = `${PAGE}?range=7d&env=production&method=POST&path=%2Fv1%2Fcharges&status=error&min=500`;
  await page.goto(link);
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ range: "7d", env: "production", method: "POST", path: "/v1/charges", status: "error", min: "500" });

  await page.context().clearCookies();
  await signIn(page, `${PAGE}?env=all`, { expires_in: 3 });
  await page.waitForTimeout(3500);
  await page.goto(`${PAGE}/${id(1)}?start=2026-12-27T14%3A58%3A13Z&span=00000000000000a1`);
  await expect(page.getByRole("heading", { level: 1, name: unnamed(id(1)) })).toBeVisible();
  expect([param(page, "start"), param(page, "span")]).toEqual(["2026-12-27T14:58:13Z", "00000000000000a1"]);
});

test("23. the route handlers refuse another project and bad input", async ({ page }) => {
  await signIn(page);
  const get = async (path: string) => {
    const res = await page.request.get(`/api/projects/${path}`);
    return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
  };
  for (const part of ["traces?env=all", "traces/timeline?env=all", "traces/facets?env=all&field=status", `traces/shapes?env=all&trace_id=${id(1)}`, "traces/endpoints?env=all", "spans?env=all", "spans/timeline?env=all", "spans/attributes?env=all"]) {
    const other = await get(`other-shop/${part}`);
    expect(other, part).toEqual({ status: 404, body: { ok: false, code: "not_found" } });
    expect((await get(`Not_A_Slug/${part}`)).status, part).toBe(422);
    expect((await get(`shop/${part}`)).body.ok, part).toBe(true);
  }
  expect((await get("shop/traces?env=all&cursor=not%20a%20cursor")).status).toBe(422);
  expect((await get(`shop/traces?env=all&cursor=${"a".repeat(513)}`)).status).toBe(422);
  expect((await get("shop/spans?env=all&cursor=not%20a%20cursor")).status).toBe(422);
  expect((await get("shop/traces/facets?env=all&field=consumer")).status).toBe(422);
  expect((await get("shop/traces/shapes?env=all&trace_id=nope")).status).toBe(422);
});

test("24. the sidebar counts the stored traces of a field's values, and filters by one of them", async ({ page }) => {
  await signIn(page);
  const panel = page.getByRole("region", { name: "Filters", exact: true });
  const facet = (name: string) => panel.getByRole("list", { name: `${name} values` }).getByRole("listitem");
  await expect(facet("Status")).toHaveText([/^OK3/, /^Failed2/]);
  await expect(facet("Type")).toHaveText([/^Request3/, /^Job1/, /^Other1/]);
  await expect(facet("App")).toHaveText([/^Shop3/, /^Billing2/]);
  await panel.getByRole("checkbox", { name: "Failed" }).click();
  await expectParams(page, { env: "all", status: "error" });
  await expect(names(page)).toHaveText(["POST /v1/charges", "poll queue"]);
  // Its own values keep their counts; the other fields count only what is left.
  await expect(facet("Type")).toHaveText([/^Request1/, /^Other1/]);
  await expect(facet("Status")).toHaveText([/^OK3/, /^Failed2/]);
  // One value a field: another one takes its place.
  await panel.getByRole("checkbox", { name: "OK" }).click();
  await expectParams(page, { env: "all", status: "ok" });
  await panel.getByRole("checkbox", { name: "Job" }).click();
  await expect(names(page)).toHaveText(["send-invoices"]);
  await panel.getByRole("button", { name: "Reset Type" }).click();
  await expectParams(page, { env: "all", status: "ok" });
  await page.getByRole("button", { name: "Reset", exact: true }).first().click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(ALL_NAMES);
});

test("25. a span attribute is picked step by step or typed, and filters both views", async ({ page }) => {
  await signIn(page);
  await openField(page, "Span attribute");
  const input = typing(page, "Span attribute");
  const options = values(page, "Span attribute");
  // A key with its count of spans, then how to compare it, then one of its values.
  await expect(options).toHaveText([/^db\.system\s*2$/, /^db\.statement\s*1$/, /^http\.status_code\s*1$/]);
  await input.fill("SYS");
  await options.filter({ hasText: "db.system" }).click();
  await expect(options).toHaveText(["db.system = …", "db.system ≠ …", "db.system contains …", /^db\.system exists/]);
  await options.first().click();
  await expect(options).toHaveText([/^postgresql/, /^redis/]);
  await options.filter({ hasText: "redis" }).click();
  await expectParams(page, { env: "all", attr: "db.system:eq:redis" });
  await expect(names(page)).toHaveText(["GET /v1/customers/{id}"]);
  await expect(chart(page)).toContainText("1 trace");
  await remove(page, "Span db.system").click();
  await expect(names(page)).toHaveText(ALL_NAMES);

  // One span meets every condition: no span of the charge has both of these.
  await type(page, "Span attribute", "db.statement contains PAYMENT");
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await type(page, "Span attribute", "http.status_code = 402");
  await expect(chips(page)).toHaveCount(2);
  await expect(box(page)).toContainText("No stored traces match");
  await remove(page, "Span http.status_code").click();
  await expect(names(page)).toHaveText(["POST /v1/charges"]);

  await page.getByRole("navigation", { name: "Rows" }).getByRole("link", { name: "Spans" }).click();
  await page.waitForURL((url) => url.pathname === SPANS);
  await expect(spanNames(page)).toHaveText(["SELECT payment_methods"]);
  await expectParams(page, { env: "all", attr: "db.statement:contains:PAYMENT" });
  await expect(chart(page, "Spans")).toContainText("1 span");
  await page.goto(`${SPANS}?env=all&attr=db.system:exists`);
  await expect(spanNames(page)).toHaveText(["SELECT payment_methods", "redis GET"]);
});

test("26. a view keeps the filters, says when they changed, and can be updated, left and deleted", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&kind=job`);
  await expect(names(page)).toHaveText(["send-invoices"]);
  await page.getByRole("button", { name: "Save view" }).click();
  const form = page.getByRole("dialog", { name: "Save view" });
  await form.getByRole("textbox", { name: "Name" }).fill("Slow jobs");
  await form.getByRole("button", { name: "Save view" }).click();
  const title = (name: string) => page.getByRole("button", { name: `${name}. Saved views`, exact: true });
  await expect(title("View: Slow jobs")).toBeVisible();
  const view = param(page, "view") as string;
  await expectParams(page, { env: "all", kind: "job", view });

  await pick(page, "Duration", "At least 1 s");
  await expectParams(page, { env: "all", kind: "job", min: "1000", view });
  await title("View: Slow jobs, unsaved changes").click();
  await page.getByRole("menuitem", { name: "Save changes to" }).click();
  await expect(title("View: Slow jobs")).toBeVisible();

  // Opened from the plain page, it brings its filters back.
  await page.goto(`${PAGE}?env=all`);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await title("Traces").click();
  await page.getByRole("menuitemradio", { name: "Slow jobs" }).click();
  await expectParams(page, { env: "all", kind: "job", min: "1000", view });
  await expect(names(page)).toHaveText(["send-invoices"]);
  await page.getByRole("button", { name: "Leave this view, back to Traces" }).click();
  await expectParams(page, { env: "all" });
  await expect(names(page)).toHaveText(ALL_NAMES);

  // The fake server keeps views for its whole life, so the test takes its own away.
  await page.goBack();
  await title("View: Slow jobs").click();
  await page.getByRole("menuitem", { name: "Edit view…" }).click();
  const edit = page.getByRole("dialog", { name: "Edit view" });
  await edit.getByRole("button", { name: "Delete view" }).click();
  await edit.getByRole("button", { name: "Delete view" }).click();
  await expectParams(page, { env: "all", kind: "job", min: "1000" });
  await title("Traces").click();
  await expect(page.getByText("No saved views yet.")).toBeVisible();
});

test("27. an export holds the newest traces of the filters, past the page on screen", async ({ page }) => {
  // The newest are the fastest here, so the list's own order would be another one.
  const rows = many(120).map((r, i) => ({ ...r, duration_ms: 100 + i }));
  await seed({ rows: [...rows, JOB] });
  await signIn(page, `${PAGE}?env=all&kind=request&sort=slowest`);
  await expect(footer(page)).toHaveText("Showing 50 of 120 stored traces");
  const start = async (format: string) => {
    await page.getByRole("button", { name: "Export traces" }).click();
    await page.getByRole("menuitem", { name: `Download as ${format}` }).click();
    const form = page.getByRole("dialog", { name: `Download traces as ${format}` });
    await form.getByRole("combobox", { name: "Traces, newest first" }).selectOption("100");
    return form;
  };
  const saved = async (form: Locator) => {
    const [file] = await Promise.all([page.waitForEvent("download"), form.getByRole("button", { name: "Export" }).click()]);
    await expect(form).toHaveCount(0);
    const chunks: Buffer[] = [];
    for await (const c of await file.createReadStream()) chunks.push(c as Buffer);
    return { name: file.suggestedFilename(), text: Buffer.concat(chunks).toString("utf8") };
  };
  const csv = await saved(await start("CSV"));
  expect(csv.name).toMatch(/^apilens-shop-traces-24h-.*\.csv$/);
  const lines = csv.text.trimEnd().split("\r\n");
  expect(lines).toHaveLength(101);
  expect(lines[0].split(",")).toContain("trace_id");
  expect(lines[1]).toContain(id(1000));
  expect(lines[100]).toContain(id(1099));
  const json = await saved(await start("JSON"));
  expect((JSON.parse(json.text) as { trace_id: string }[]).map((r) => r.trace_id)).toEqual(rows.slice(0, 100).map((r) => r.trace_id));

  const form = await start("CSV");
  await seed({ rows, fail: ["list"] });
  await form.getByRole("button", { name: "Export" }).click();
  await expect(form.getByRole("alert")).toHaveText("We couldn’t read the traces just now. Try again.");
});

test("28. the filter sidebar can be hidden, and stays hidden after a reload", async ({ page }) => {
  await signIn(page);
  const panel = page.getByRole("region", { name: "Filters", exact: true });
  await expect(panel).toBeVisible();
  await page.getByRole("button", { name: "Hide filters" }).click();
  await expect(panel).toBeHidden();
  await page.reload();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(panel).toBeHidden();
  await page.getByRole("button", { name: "Show filters" }).click();
  await expect(panel).toBeVisible();
});

test("29. the Spans chart keeps both counts when one outcome is picked", async ({ page }) => {
  await signIn(page, `${SPANS}?env=all`);
  const outcome = (name: string) => chart(page, "Spans").getByRole("group", { name: "Filter by level" }).getByRole("button", { name });
  await expect(outcome("OK")).toHaveText("OK6");
  await expect(outcome("Failed")).toHaveText("Failed2");
  await outcome("Failed").click();
  await expectParams(page, { env: "all", status: "error" });
  await expect(spanNames(page)).toHaveText(["POST /v1/charges", "poll queue"]);
  await expect(outcome("OK")).toHaveText("OK6");
  expect(await lastRead("spans")).toMatchObject({ status: "error" });
});

test("30. a click on a row's time opens the trace, in both views, while resting on it shows its card", async ({ page }) => {
  await signIn(page);
  const time = table(page).locator("tbody tr").first().locator("time");
  await time.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: "Timestamp" })).toBeVisible();
  await time.click();
  await expect(drawer(page).getByRole("heading", { level: 2, name: unnamed(id(1)) })).toBeVisible();
  await expectParams(page, { env: "all", trace: id(1), start: CHARGE.start as string });
  await expect(page.getByRole("tooltip").filter({ hasText: "Timestamp" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);

  // The Spans view's time opens its trace at that span.
  await page.getByRole("navigation", { name: "Rows" }).getByRole("link", { name: "Spans" }).click();
  await table(page, "Stored spans").locator("tbody tr").first().locator("time").click();
  await expect(drawer(page)).toBeVisible();
  expect(param(page, "trace")).toBe(id(1));
  expect(param(page, "span")).toBeTruthy();
});
