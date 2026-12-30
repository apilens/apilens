// The Traces area against the fake identity (e2e-fake/fake-identity.ts), whose stored traces are in
// e2e-fake/fake-traces.ts: `/__fake/traces` seeds them, makes a read fail or wait, and lists the
// reads it answered. No email is sent by any test here.
import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";
import type { FakeTrace, TraceReadName, TraceSeed } from "./fake-traces.ts";

const IDENTITY = "http://localhost:18080";
const PAGE = "/project/shop/traces";
const SHOP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const BILLING = "8a2d3b4c-5e6f-4a71-9bac-1d2e3f4a5b6c";

const id = (n: number) => n.toString(16).padStart(32, "0");
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const CHARGE: FakeTrace = {
  trace_id: id(1), start: minutesAgo(5), duration_ms: 2410, root_status_code: 500, method: "POST", path: "/v1/charges", consumer_id: "acme",
  services: ["payments-api", "ledger"], db_ms: 1080, http_ms: 895, app_ids: [SHOP],
  stored_spans: [
    { name: "POST /v1/charges", kind: "server", duration_ms: 2410, status: "error" },
    { name: "SELECT payment_methods", span_id: "00000000000000a1", kind: "db", duration_ms: 412, dep_kind: "db", dep_system: "postgresql", dep_target: "payments" },
    { name: "SELECT payment_methods", kind: "db", duration_ms: 20, dep_kind: "db", dep_system: "postgresql", dep_target: "payments" },
    { name: "POST api.bank.example", kind: "http", duration_ms: 895, dep_kind: "http", dep_system: "http", dep_target: "api.bank.example" },
  ],
};
const CUSTOMER: FakeTrace = {
  trace_id: id(2), start: minutesAgo(10), duration_ms: 512, root_status_code: 200, method: "GET", path: "/v1/customers/{id}", consumer_id: "globex",
  services: ["payments-api"], db_ms: 498, app_ids: [SHOP],
  stored_spans: [
    { name: "GET /v1/customers/{id}", kind: "internal", duration_ms: 512 },
    { name: "redis GET", kind: "client", duration_ms: 2, dep_kind: "cache", dep_system: "redis" },
  ],
};
const JOB: FakeTrace = {
  trace_id: id(3), start: minutesAgo(15), duration_ms: 1200, kind: "job", job_name: "send-invoices", services: ["worker"], app_ids: [SHOP],
  stored_spans: [{ name: "publish invoices", kind: "producer", duration_ms: 1200, dep_kind: "queue", dep_system: "kafka" }],
};
const LOOSE: FakeTrace = {
  trace_id: id(4), start: minutesAgo(20), duration_ms: 3, kind: "unattributed", root_name: "poll queue", services: ["worker"], app_ids: [BILLING],
  stored_spans: [{ name: "poll queue", kind: "consumer", duration_ms: 3, status: "error", dep_kind: "other", dep_system: "files" }],
};
const REFUND: FakeTrace = { trace_id: id(5), start: minutesAgo(25), duration_ms: 90, root_status_code: 422, method: "POST", path: "/v1/refunds", environment: "staging", services: ["payments-api"], app_ids: [BILLING] };
const OLD: FakeTrace = { trace_id: id(6), start: minutesAgo(3 * 24 * 60), duration_ms: 0.4, root_status_code: 200, method: "GET", path: "/v1/invoices", services: ["payments-api"], app_ids: [SHOP] };
const ROWS = [CHARGE, CUSTOMER, JOB, LOOSE, REFUND, OLD];

/** The title of the page of a trace that has no name, such as one the fake server does not hold. */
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

const table = (page: Page) => page.getByRole("table", { name: "Stored traces" });
const names = (page: Page) => table(page).locator("tbody .trx-link");
const matches = (page: Page) => page.getByRole("table", { name: "Traces with a matching span" }).locator("tbody .trx-link");
const chips = (page: Page) => page.getByRole("list", { name: "Active filters" }).getByRole("listitem");
const footer = (page: Page) => page.locator(".trx-foot");
const bar = (page: Page, name: RegExp) => page.getByRole("group", { name: "Trace duration" }).getByRole("button", { name });
const addFilter = (page: Page) => page.getByRole("button", { name: "Add filter…" });
const values = (page: Page, field: string) => page.getByRole("listbox", { name: `${field} values` }).getByRole("option");
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const expectParams = (page: Page, want: Record<string, string>) => expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toEqual(want);

async function openField(page: Page, field: string) {
  await addFilter(page).click();
  await page.getByRole("listbox", { name: "Fields" }).getByRole("option", { name: field }).click();
}
async function pick(page: Page, field: string, value: string | RegExp) {
  await openField(page, field);
  await values(page, field).filter({ hasText: value }).first().click();
}
async function search(page: Page, text: string) {
  const box = page.getByRole("textbox", { name: "Find spans by name" });
  await box.fill(text);
  await box.press("Enter");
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

test("1. the sidebar has the Traces area with both pages", async ({ page }) => {
  await signIn(page, "/project/shop/traffic?env=all");
  const nav = page.getByRole("navigation", { name: "Pages" });
  await nav.getByRole("button", { name: "Traces" }).click();
  await nav.getByRole("link", { name: "Traces", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Traces" })).toBeVisible();
  // The folded sidebar shows an area's pages while the pointer is over it.
  await page.mouse.move(600, 400);
  await nav.hover();
  await expect(nav.getByRole("link", { name: "Traces", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(names(page)).toHaveText(ALL_NAMES);
  await nav.getByRole("link", { name: "Dependencies" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Dependencies" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/project/shop/dependencies");
});

test("2. a slow first load shows the frame with loading rows, then the traces", async ({ page }) => {
  await seed({ rows: ROWS, delay_ms: { list: 2500 } });
  await signIn(page, `${PAGE}?env=all&kind=request`, { wait: false });
  await expect(footer(page)).toHaveText("Loading traces…");
  await expect(page.getByRole("heading", { level: 1, name: "Traces" })).toBeVisible();
  await expect(page.getByText("Type")).toBeVisible();
  await expect(page.locator(".trx-table .trx-bone").first()).toBeVisible();

  await expect(names(page)).toHaveText(["POST /v1/charges", "GET /v1/customers/{id}", "POST /v1/refunds"]);
  await expect(page.locator(".trx-bone")).toHaveCount(0);
  await expect(page.getByText("Stored traces only. Failed and slow requests are normally kept; the rest are a sample.")).toBeVisible();
  await expect(table(page).getByRole("columnheader")).toHaveText(["Started", "Status", "Trace", "Services", "Database", "HTTP", "Spans", "Failed", "Duration"]);
  const first = table(page).locator("tbody tr").first().getByRole("cell");
  await expect(first.nth(0)).toHaveText(/^\d\d [A-Z][a-z]{2} \d\d:\d\d:\d\d$/);
  await expect(first).toHaveText([/./, "500", "POST /v1/charges", "payments-api, ledger", "1.08 s", "895 ms", "4", "1", "2.41 s"]);
  await expect(table(page).locator("tbody tr").nth(1).getByRole("cell").nth(5)).toHaveText("–");
  await expect(footer(page)).toHaveText("Showing 3 of 3 stored traces");
});

test("2b. on arrival a slow part holds up no other", async ({ page }) => {
  await signIn(page, "/project/shop/dependencies");
  await seed({ rows: ROWS, delay_ms: { histogram: 4000 } });
  await page.goto(`${PAGE}?env=all`, { waitUntil: "commit" });
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(page.locator(".trx-chart")).toHaveAttribute("aria-busy", "true");
  await expect(bar(page, /^1 s to 2 s/)).toBeVisible();

  await seed({ rows: ROWS, delay_ms: { list: 4000 } });
  await page.goto(`${PAGE}?env=all`, { waitUntil: "commit" });
  await expect(bar(page, /^1 s to 2 s/)).toBeVisible();
  await expect(footer(page)).toHaveText("Loading traces…");
  await expect(names(page)).toHaveText(ALL_NAMES);
  // Each was read once: the browser used the server's answers.
  expect([(await reads("list")).length, (await reads("histogram")).length]).toEqual([1, 1]);
});

test("3. the time range, app and environment change the URL, the chips and every read", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await page.getByRole("button", { name: "Edit time range: Last 24 hours" }).click();
  await page.getByRole("radio", { name: "Last 7 days" }).click();
  await expectParams(page, { range: "7d", env: "all" });
  await expect(names(page)).toHaveText([...ALL_NAMES, "GET /v1/invoices"]);
  await expect(chips(page).first()).toContainText("Last 7 days");

  await page.getByRole("button", { name: "App: All apps" }).click();
  await page.getByRole("dialog", { name: "Apps" }).getByRole("link", { name: "Billing" }).click();
  await expect(page.getByRole("button", { name: "App: Billing" })).toBeVisible();
  await expect(names(page)).toHaveText(["poll queue", "POST /v1/refunds"]);

  await page.getByRole("button", { name: "Environment: All environments" }).click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("link", { name: "staging" }).click();
  await expect(names(page)).toHaveText(["POST /v1/refunds"]);
  await expectParams(page, { range: "7d", env: "staging", app: BILLING });
  expect(await lastRead("list")).toEqual({ range: "7d", env: "staging", app: BILLING, sort: "latest", limit: "50" });
  expect(await lastRead("histogram")).toEqual({ range: "7d", env: "staging", app: BILLING });

  // A length the API has no name for becomes a window.
  await page.getByRole("button", { name: /^Edit time range/ }).click();
  await page.getByRole("radio", { name: "Last 10 minutes" }).click();
  await expect.poll(() => param(page, "from")).toMatch(/Z$/);
  const span = Date.parse(param(page, "to") ?? "") - Date.parse(param(page, "from") ?? "");
  expect(span).toBe(600_000);
});

test("4. each fixed filter adds a chip, is replaced by its next value, and can be removed", async ({ page }) => {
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
    await expect(chips(page)).toHaveCount(2);
    await expect(chips(page).nth(1)).toContainText(field);
    await expectParams(page, { env: "all", [key]: stored });
    await expect(names(page)).toHaveText(rows);
    // The next value of the same field replaces this one; another field starts without it.
    const next = cases[cases.findIndex((c) => c[0] === field && c[1] === value) + 1];
    if (next?.[0] === field) continue;
    await page.getByRole("button", { name: new RegExp(`^Remove filter: ${field}`) }).click();
    await expect(chips(page)).toHaveCount(1);
    await expectParams(page, { env: "all" });
    await expect(names(page)).toHaveText(ALL_NAMES);
  }
  // A chip opens its own values.
  await pick(page, "Outcome", "Failed");
  await page.getByRole("button", { name: "Change filter: Outcome = Failed" }).click();
  await values(page, "Outcome").filter({ hasText: "Succeeded" }).click();
  await expectParams(page, { env: "all", status: "ok" });
});

test("5. endpoints and consumers load when their panel opens, without counts, and can be searched", async ({ page }) => {
  const ep = (method: string, path: string, requests: number, app_id: string, extra = {}) => ({ method, path, requests, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 1, p95_ms: 1, app_id, ...extra });
  const endpoints = [ep("GET", "/v1/customers/{id}", 90, SHOP), ep("POST", "/v1/charges", 60, SHOP), ep("POST", "/v1/charges", 50, BILLING), ep("GET", "/idle", 0, SHOP, { discovered_only: true })];
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints } } });
  const row = (n: number, consumer_id: string, consumer_name: string) => ({ id: `r${n}`, timestamp: minutesAgo(n), method: "GET", path: "/", status_code: 200, response_time_ms: 1, environment: "production", consumer_id, consumer_name, app_id: SHOP });
  await post("/__fake/requests", { project: "shop", rows: [row(1, "acme", "Acme Inc"), row(2, "acme", "Acme Inc"), row(3, "globex", "")] });
  await signIn(page);

  await openField(page, "Endpoint");
  await expect(values(page, "Endpoint")).toHaveText(["POST /v1/charges", "GET /v1/customers/{id}"]);
  await page.getByRole("combobox").fill("CUST");
  await expect(values(page, "Endpoint")).toHaveText(["GET /v1/customers/{id}"]);
  await page.getByRole("combobox").fill("nothing");
  await expect(page.getByRole("dialog", { name: "Add filter" }).getByText("No matches.")).toBeVisible();
  await page.getByRole("combobox").fill("charges");
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "all", method: "POST", path: "/v1/charges" });
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await page.getByRole("button", { name: /^Remove filter: Endpoint/ }).click();

  // A route stored without a leading slash filters too, and a list the API cut short says so.
  await seed({ rows: [...ROWS, { ...CUSTOMER, trace_id: id(8), path: "api/orders/{id}" }] });
  const busy = Array.from({ length: 499 }, (_, i) => ep("GET", `/busy/${i}`, 1000 - i, SHOP));
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints: [...busy, ep("GET", "api/orders/{id}", 5, SHOP)] } } });
  await openField(page, "Endpoint");
  await expect(page.getByText("Only the 500 busiest endpoints are listed.")).toBeVisible();
  await page.getByRole("combobox").fill("nothing");
  await expect(page.getByText("No matches. Only the 500 busiest endpoints are listed.")).toBeVisible();
  await page.getByRole("combobox").fill("orders");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Change filter: Endpoint = GET api/orders/{id}" })).toBeVisible();
  await expect(names(page)).toHaveText(["GET api/orders/{id}"]);
  await page.getByRole("button", { name: /^Remove filter: Endpoint/ }).click();
  await seed({ rows: ROWS });

  await openField(page, "Consumer");
  await expect(values(page, "Consumer")).toHaveText(["Acme Incacme", "globex"]);
  await page.getByRole("combobox").fill("glo");
  await expect(values(page, "Consumer")).toHaveText(["globex"]);
  await values(page, "Consumer").first().click();
  await expectParams(page, { env: "all", consumer: "globex" });
  await expect(names(page)).toHaveText(["GET /v1/customers/{id}"]);

  await post("/__fake/facets-down", { project: "shop", down: true });
  await page.getByRole("button", { name: /^Change filter: Consumer/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Couldn’t load consumers." })).toBeVisible();
});

test("6. a bar filters to its bucket, and clears it when it is selected again", async ({ page }) => {
  await signIn(page);
  await expect(page.locator(".trx-chart__head")).toContainText("5 stored traces");
  await expect(bar(page, /^1 s to 2 s, 1 trace$/)).toBeEnabled();
  await expect(bar(page, /^10 s to 30 s, 0 traces$/)).toBeDisabled();
  await bar(page, /^1 s to 2 s/).click();
  await expectParams(page, { env: "all", min: "1000", max: "2000" });
  await expect(bar(page, /^1 s to 2 s/)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.trx-bar__fill[aria-pressed="true"]')).toHaveCount(1);
  await expect(chips(page).nth(1)).toContainText("1 s to 2 s");
  await expect(names(page)).toHaveText(["send-invoices"]);
  await expect(page.locator(".trx-chart__head")).toContainText("1 of 5 stored traces took 1 s to 2 s");
  // The chart's own read never carries the duration.
  expect(await lastRead("histogram")).toEqual({ range: "24h" });
  await bar(page, /^1 s to 2 s/).click();
  await expectParams(page, { env: "all" });
  await expect(chips(page)).toHaveCount(1);
  await expect(names(page)).toHaveText(ALL_NAMES);
});

test("7. Duration and Started order the list", async ({ page }) => {
  await signIn(page);
  const header = (name: string) => table(page).getByRole("columnheader", { name });
  await expect(header("Started")).toHaveAttribute("aria-sort", "descending");
  await header("Duration").getByRole("button").click();
  await expect(names(page)).toHaveText(["POST /v1/charges", "send-invoices", "GET /v1/customers/{id}", "POST /v1/refunds", "poll queue"]);
  await expect(header("Duration")).toHaveAttribute("aria-sort", "descending");
  await expect(header("Started")).not.toHaveAttribute("aria-sort", /./);
  await expectParams(page, { env: "all", sort: "slowest" });
  await header("Started").getByRole("button").click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expectParams(page, { env: "all" });
});

test("8. Load more adds each row once, survives a failure, and ends on the last page", async ({ page }) => {
  const rows = many(120);
  await seed({ rows });
  await signIn(page);
  await expect(footer(page)).toContainText("Showing 50 of 120 stored traces");
  await seed({ rows, fail: ["more"] });
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(footer(page)).toContainText("Couldn’t load more.");
  await expect(names(page)).toHaveCount(50);

  // The third trace now sorts after the fiftieth, so the next page holds it again.
  const moved = rows.map((r, i) => (i === 2 ? { ...r, start: new Date(Date.parse(rows[49].start as string) - 500).toISOString() } : r));
  await seed({ rows: moved });
  await footer(page).getByRole("button", { name: "Try again" }).click();
  await expect(footer(page)).toContainText("Showing 99 of 120 stored traces");
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(footer(page)).toContainText("Showing 120 of 120 stored traces");
  await expect(footer(page).getByRole("button")).toHaveCount(0);
  expect(new Set(await names(page).allTextContents()).size).toBe(120);
});

test("9. a span search pauses the filters it cannot use, and clearing it brings them back", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&min=500&kind=request&dep=db`);
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await search(page, "  payment_METHODS ");
  await expectParams(page, { env: "all", min: "500", kind: "request", dep: "db", q: "payment_METHODS" });
  await expect(matches(page)).toHaveText(["SELECT payment_methods"]);
  const cells = page.getByRole("table", { name: "Traces with a matching span" }).locator("tbody tr").getByRole("cell");
  await expect(cells).toHaveText(["SELECT payment_methods", "postgresql · payments", "payments-api", "POST /v1/charges", "2", "0", "432 ms", "412 ms"]);
  await expect(footer(page)).toHaveText("1 trace with a matching stored span");
  await expect(page.getByText("Endpoint, consumer, type and trace duration filters don’t apply while you search spans.")).toBeVisible();
  await expect(page.locator(".trx-chart")).toHaveCount(0);
  await expect(page.locator(".exp-pill.is-paused")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Change filter: Duration ≥ 500 ms, paused" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Remove filter: Dependency = Database" })).toBeEnabled();
  expect(await lastRead("spans")).toEqual({ range: "24h", dep_kind: "db", name: "payment_METHODS", sort: "slowest", limit: "100" });
  await addFilter(page).click();
  await expect(page.getByRole("option", { name: "Type" })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  // The list is read again: its rows from before the search are not shown meanwhile.
  await seed({ rows: ROWS, delay_ms: { list: 1000 } });
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(footer(page)).toHaveText("Loading traces…");
  await expect(names(page)).toHaveCount(0);
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await expect(page.locator(".exp-pill.is-paused")).toHaveCount(0);
  await expect(page.locator(".trx-chart")).toBeVisible();
  expect(await lastRead("list")).toMatchObject({ min_duration_ms: "500", kind: "request", dep_kind: "db" });

  await seed({ rows: many(101) });
  await open(page, `env=all&q=items`);
  await expect(footer(page)).toHaveText("Showing 100 traces with a matching stored span. More match, so narrow the search or the time range.");
});

test("10. Refresh brings new traces and keeps the filters", async ({ page }) => {
  await signIn(page, `${PAGE}?env=all&kind=job`);
  await expect(names(page)).toHaveText(["send-invoices"]);
  await seed({ rows: [...ROWS, { ...JOB, trace_id: id(7), start: minutesAgo(1), job_name: "close-month" }], delay_ms: { list: 800 } });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Refresh" })).toHaveAttribute("aria-busy", "true");
  await expect(names(page)).toHaveText(["send-invoices"]);
  await expect(names(page)).toHaveText(["close-month", "send-invoices"]);
  await expect(page.getByRole("button", { name: "Refresh" })).not.toHaveAttribute("aria-busy", /./);
  await expectParams(page, { env: "all", kind: "job" });

  // No next page is asked for while the list is being replaced: it would not follow the new one.
  const rows = many(60);
  await seed({ rows });
  await open(page, "env=all");
  await seed({ rows: [{ ...JOB, trace_id: id(8), start: minutesAgo(0), job_name: "newest" }, ...rows], delay_ms: { list: 1000 } });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("button", { name: "Load more" })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("button", { name: "Load more" }).dispatchEvent("click");
  await expect(names(page).first()).toHaveText("newest");
  expect(await reads("more")).toEqual([]);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(footer(page)).toContainText("Showing 61 of 61 stored traces");

  // The list fails and is tried again while the refreshed chart is still on its way.
  await seed({ rows, fail: ["list"], delay_ms: { histogram: 1500 } });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Couldn’t load traces")).toBeVisible();
  await seed({ rows });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(footer(page)).toContainText("Showing 50 of 60 stored traces");
  await expect(page.getByRole("button", { name: "Refresh" })).not.toHaveAttribute("aria-busy", /./);
  await expect(page.getByRole("button", { name: "Load more" })).not.toHaveAttribute("aria-disabled", /./);
});

test("11. nothing stored, nothing matching, and no matching span each say so", async ({ page }) => {
  const box = page.getByRole("status").filter({ has: page.getByRole("heading", { level: 2 }) });
  await seed({});
  await signIn(page);
  await expect(box).toContainText("No traces in the last 7 days");
  // Older traces may still be kept, so the time range and filters stay.
  await expect(page.locator(".trx-tools")).toBeVisible();
  await box.getByRole("link", { name: "Set up tracing" }).click();
  await page.waitForURL((url) => url.pathname === "/project/shop/settings/sdk");

  // Something is stored, but not in the last 24 hours.
  await seed({ rows: [OLD] });
  await open(page, `env=staging`);
  await expect(box).toContainText("No stored traces match");
  await box.getByRole("button", { name: "Show the last 7 days" }).click();
  await expectParams(page, { range: "7d", env: "all" });
  await expect(names(page)).toHaveText(["GET /v1/invoices"]);

  await open(page, `env=production&kind=job&app=${SHOP}&sort=slowest`);
  await expect(box).toContainText("No stored traces match");
  await expect(page.locator(".trx-chart")).toHaveCount(0);
  await box.getByRole("button", { name: "Clear filters" }).click();
  await expectParams(page, { env: "production", sort: "slowest" });

  await open(page, `env=all&q=nowhere`);
  await expect(box).toContainText("No stored spans match");
  await box.getByRole("button", { name: "Clear search" }).click();
  await expectParams(page, { env: "all" });
});

test("12. a failed read shows its own error, and Try again repairs it", async ({ page }) => {
  const box = page.getByRole("alert").filter({ has: page.getByRole("heading") });
  await seed({ rows: ROWS, fail: ["list"] });
  await signIn(page);
  await expect(box).toContainText("Couldn’t load traces");
  await expect(bar(page, /^1 s to 2 s/)).toBeVisible();
  await seed({ rows: ROWS });
  await box.getByRole("button", { name: "Try again" }).click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  expect(await reads("histogram")).toEqual([]);

  await seed({ rows: ROWS, fail: ["histogram"] });
  await open(page, `env=all`);
  await expect(names(page)).toHaveText(ALL_NAMES);
  const chartError = page.locator(".trx-chart").getByRole("alert");
  await expect(chartError).toContainText("Couldn’t load trace durations.");
  await seed({ rows: ROWS });
  await chartError.getByRole("button", { name: "Try again" }).click();
  await expect(bar(page, /^1 s to 2 s/)).toBeVisible();
  expect(await reads("list")).toEqual([]);

  await seed({ rows: ROWS, fail: ["list", "histogram"] });
  await open(page, `env=all`);
  await expect(box).toContainText("Couldn’t load traces");
  await expect(page.locator(".trx-chart")).toHaveCount(0);
  await seed({ rows: ROWS });
  await box.getByRole("button", { name: "Try again" }).click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(bar(page, /^1 s to 2 s/)).toBeVisible();

  await seed({ rows: ROWS, fail: ["spans"] });
  await open(page, `env=all&q=payment`);
  await expect(box).toContainText("Couldn’t search spans");
  await seed({ rows: ROWS });
  await box.getByRole("button", { name: "Try again" }).click();
  await expect(matches(page)).toHaveText(["SELECT payment_methods"]);

  // Without the project's apps, an app in the URL is still shown and can be let go.
  await seed({ rows: ROWS, apps_down: true });
  await open(page, `env=all&app=${BILLING}`);
  await expect(names(page)).toHaveText(["poll queue", "POST /v1/refunds"]);
  await page.getByRole("button", { name: "App: Unknown app" }).click();
  await page.getByRole("link", { name: "Show all apps" }).click();
  await expect(names(page)).toHaveText(ALL_NAMES);
  await expect(page.getByRole("button", { name: /^App:/ })).toHaveCount(0);
});

test("13. a trace row and a search row open the trace, and a malformed id is not found", async ({ page }) => {
  await signIn(page);
  // Anywhere on the row opens it.
  const spans = await table(page).locator("tbody tr").first().getByRole("cell").nth(6).boundingBox();
  if (!spans) throw new Error("the Spans cell has no box");
  await page.mouse.click(spans.x + spans.width / 2, spans.y + spans.height / 2);
  await page.waitForURL((url) => url.pathname === `${PAGE}/${id(1)}`);
  expect(param(page, "start")).toBe(CHARGE.start);
  await expect(page.getByRole("heading", { level: 1, name: unnamed(id(1)) })).toBeVisible();

  await open(page, `env=all&q=payment`);
  await matches(page).first().click();
  await page.waitForURL((url) => url.pathname === `${PAGE}/${id(1)}`);
  expect([param(page, "start"), param(page, "span")]).toEqual([CHARGE.start, "00000000000000a1"]);

  for (const bad of ["nope", id(1).slice(1), `${id(1)}0`, "Z".repeat(32)]) expect((await page.goto(`${PAGE}/${bad}`))?.status(), bad).toBe(404);
});

test("14. a link, a reload and Back show the same view", async ({ page }) => {
  const link = `${PAGE}?range=7d&env=production&status=ok&sort=slowest`;
  await signIn(page, link);
  const first = ["send-invoices", "GET /v1/customers/{id}", "GET /v1/invoices"];
  await expect(names(page)).toHaveText(first);
  await page.reload();
  await expect(names(page)).toHaveText(first);
  await expect(chips(page)).toHaveCount(2);

  await pick(page, "Type", "Request");
  await expect(names(page)).toHaveText(first.slice(1));
  await pick(page, "Duration", "At least 500 ms");
  await expect(names(page)).toHaveText(first.slice(1, 2));
  await page.goBack();
  await expect(names(page)).toHaveText(first.slice(1));
  await expect(chips(page)).toHaveCount(3);
  await page.goBack();
  await expect(names(page)).toHaveText(first);
  expect(page.url()).toContain(link);

  await names(page).first().click();
  await page.waitForURL((url) => url.pathname === `${PAGE}/${id(3)}`);
  // The view is read again, so it is not the list of the first visit.
  await seed({ rows: [...ROWS, { ...JOB, trace_id: id(9), duration_ms: 1300, job_name: "close-month" }] });
  await page.goBack();
  await expect(names(page)).toHaveText(["close-month", ...first]);
  expect(page.url()).toContain(link);

  // The same for an answer that came when the browser had already read the view.
  await open(page, "env=all");
  await pick(page, "Type", "Job");
  await page.getByRole("button", { name: /^Remove filter: Type/ }).click();
  await expect(names(page)).toHaveCount(6);
  const nav = page.getByRole("navigation", { name: "Pages" });
  await seed({ rows: ROWS });
  await nav.hover();
  await nav.getByRole("link", { name: "Traces", exact: true }).click();
  await expect.poll(async () => (await reads("list")).length).toBe(1);
  await page.mouse.move(600, 400);
  await names(page).filter({ hasText: "send-invoices" }).click();
  await page.waitForURL((url) => url.pathname === `${PAGE}/${id(3)}`);
  await seed({ rows: [LOOSE] });
  await page.goBack();
  await expect(names(page)).toHaveText(["poll queue"]);
});

test("15. a slow answer does not replace a newer filter's", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await seed({ rows: ROWS, delay_ms: { list: 1500, histogram: 1500 } });
  await pick(page, "Type", "Job");
  await expect.poll(async () => (await reads("list")).length).toBe(1);
  await expect(footer(page)).toHaveText("Loading traces…");
  await seed({ rows: ROWS });
  await pick(page, "Type", "Request");
  const requests = ["POST /v1/charges", "GET /v1/customers/{id}", "POST /v1/refunds"];
  await expect(names(page)).toHaveText(requests);
  await page.waitForTimeout(1800);
  await expect(names(page)).toHaveText(requests);
  await expect(page.locator(".trx-chart__head")).toContainText("3 stored traces");
});

test("16. the keyboard adds a filter, selects a bar, orders the list and opens a row", async ({ page }) => {
  await signIn(page);
  await expect(names(page)).toHaveText(ALL_NAMES);
  await addFilter(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("combobox")).toBeFocused();
  // Into Outcome's values and back again, then a field found by typing.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await expect(values(page, "Outcome")).toHaveCount(2);
  await page.keyboard.press("ArrowLeft");
  await expect(values(page, "Outcome")).toHaveCount(0);
  await page.keyboard.type("typ");
  await page.keyboard.press("Enter");
  await expect(values(page, "Type").first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "all", kind: "request" });
  await expect(addFilter(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Add filter" })).toHaveCount(0);
  await expect(addFilter(page)).toBeFocused();
  // Also when the focus is on the button, and after a click beside the options.
  await page.keyboard.press("Enter");
  await page.getByText("Fields", { exact: true }).click();
  await expect(page.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(addFilter(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Add filter" })).toHaveCount(0);

  await bar(page, /^2 s to 5 s/).focus();
  await page.keyboard.press("Enter");
  await expectParams(page, { env: "all", kind: "request", min: "2000", max: "5000" });
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await expect(bar(page, /^2 s to 5 s/)).toBeFocused();
  await table(page).getByRole("button", { name: "Duration" }).focus();
  await page.keyboard.press("Enter");
  await expect(table(page).getByRole("columnheader", { name: "Duration" })).toHaveAttribute("aria-sort", "descending");
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await names(page).first().focus();
  await page.keyboard.press("Enter");
  await page.waitForURL((url) => url.pathname === `${PAGE}/${id(1)}`);
});

test("17. a path and a span name with HTML in them are text", async ({ page }) => {
  const html = '<img src=x onerror="window.hacked=1">';
  await seed({ rows: [{ ...CHARGE, path: `/${html}`, services: [html], stored_spans: [{ name: html, duration_ms: 5, dep_kind: "db", dep_system: html }] }] });
  await signIn(page);
  await expect(names(page)).toHaveText([`POST /${html}`]);
  await search(page, "<img");
  await expect(matches(page)).toHaveText([html]);
  expect(await page.locator(".trx img").count()).toBe(0);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test("18. no serious accessibility problem in the list, menu, search and states, light and dark", async ({ page }) => {
  test.setTimeout(120_000);
  const check = async (what: string, ready: Locator) => {
    await expect(ready).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`), what).toEqual([]);
  };
  await signIn(page);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await seed({ rows: ROWS });
    await open(page, `env=all&min=500`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await check(`${theme} list`, names(page).first());
    await openField(page, "Outcome");
    await check(`${theme} menu`, values(page, "Outcome").first());
    await open(page, `env=all&min=500&q=payment`);
    await check(`${theme} search`, matches(page).first());
    await open(page, `env=all&q=nowhere`);
    await check(`${theme} no span match`, page.getByText("No stored spans match"));
    await open(page, `env=all&min=60000&kind=job`);
    await check(`${theme} no match with filters`, page.getByRole("button", { name: "Clear filters" }));
    await open(page, `range=1h&env=staging&from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z`);
    await check(`${theme} no match without filters`, page.getByRole("button", { name: "Show the last 7 days" }));
    await seed({ rows: ROWS, fail: ["spans"] });
    await open(page, `env=all&q=payment`);
    await check(`${theme} search failed`, page.getByText("Couldn’t search spans"));
    await seed({ rows: ROWS, fail: ["list", "histogram"] });
    await open(page, `env=all`);
    await check(`${theme} failed`, page.getByText("Couldn’t load traces"));
    await seed({ rows: ROWS, fail: ["histogram"] });
    await open(page, `env=all`);
    await check(`${theme} chart failed`, page.getByText("Couldn’t load trace durations."));
    await seed({});
    await open(page, `env=all`);
    await check(`${theme} nothing yet`, page.getByText("No traces in the last 7 days"));
    await seed({ rows: ROWS });
    await open(page, `env=all`);
    await expect(names(page).first()).toBeVisible();
    await seed({ rows: ROWS, delay_ms: { list: 6000, histogram: 6000 } });
    await page.getByRole("button", { name: "Duration" }).click();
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
  await expect(environments.getByRole("listitem")).toHaveText(["staging1"]);
  await environments.getByRole("link", { name: "staging" }).click();
  await expect.poll(() => param(page, "env")).toBe("staging");
  await expect(page.getByRole("button", { name: "Environment: staging" })).toBeVisible();
});

test("20. a session that ends while the page is open leads to sign-in", async ({ page }) => {
  // Near its end from the start: the page still reads with it, a route handler must renew it first.
  await signIn(page, `${PAGE}?env=all`, { expires_in: 60, refreshable: false });
  await expect(names(page)).toHaveText(ALL_NAMES);
  await pick(page, "Type", "Job");
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("reason") === "session_expired");
});

test("21. the environment is the default until one is picked, and then the remembered one", async ({ page }) => {
  await post("/__fake/requests", { project: "shop", rows: [], environments: ["production", "staging"] });
  const saved = () => page.evaluate(() => localStorage.getItem("apilens:env:shop"));
  const env = (name: string) => page.getByRole("button", { name: `Environment: ${name}` });
  const production = ALL_NAMES.slice(0, 4);
  await signIn(page, PAGE);
  await expect(names(page)).toHaveText(production);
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
  expect((await reads("histogram")).map((q) => q.env)).toEqual(asked.map((q) => q.env));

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
  for (const part of ["traces?env=all", "traces/histogram?env=all", "traces/spans?env=all&q=payment", "traces/endpoints?env=all"]) {
    const other = await get(`other-shop/${part}`);
    expect(other, part).toEqual({ status: 404, body: { ok: false, code: "not_found" } });
    expect((await get(`Not_A_Slug/${part}`)).status, part).toBe(422);
    expect((await get(`shop/${part}`)).body.ok, part).toBe(true);
  }
  expect((await get("shop/traces?env=all&cursor=not%20a%20cursor")).status).toBe(422);
  expect((await get(`shop/traces?env=all&cursor=${"a".repeat(513)}`)).status).toBe(422);
  expect((await get("shop/traces/spans?env=all")).status).toBe(422);
  expect((await get("shop/traces/spans?env=all&q=%20")).status).toBe(422);
});
