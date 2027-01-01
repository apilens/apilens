// Explore request log (#585, revamped in #1052 and #1061) and its filters against the fake identity
// (e2e-fake/fake-identity.ts), which plays the query role: `GET /requests` answers what
// `/__fake/requests` seeded for shop; `/__fake/query-down` makes it answer 503. No email is sent by
// any test here.
import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const PAGE = "/project/shop/explore";
const SHOP = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

type Row = Record<string, unknown>;

const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();

function row(i: number, extra: Row = {}): Row {
  return {
    id: `req_${i}`,
    timestamp: ago(200 + i * 420),
    app_id: SHOP,
    method: "GET",
    path: "/orders/{id}",
    raw_path: `/orders/${1000 + i}`,
    status_code: 200,
    response_time_ms: 42,
    request_size: 0,
    response_size: 1234,
    environment: "production",
    ip_address: "203.0.113.7",
    consumer_id: "c_acme",
    consumer_name: "Acme Corp",
    consumer_group: "",
    sampled: true,
    trace_id: (0x4bf92f35_0000 + i).toString(16).padStart(32, "0"),
    ...extra,
  };
}

const ROWS = [
  row(0),
  row(1, { method: "POST", path: "/charge", raw_path: "/charge", status_code: 502, response_time_ms: 2480, response_size: 88, consumer_id: "", consumer_name: "" }),
  row(2, { status_code: 404, response_time_ms: 640, sampled: false, response_size: 0, consumer_name: "", consumer_id: "c_beta" }),
];

async function seed(rows: Row[] | null, environments?: string[]) {
  const res = await fetch(`${IDENTITY}/__fake/requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "shop", rows, environments }),
  });
  expect(res.status).toBe(204);
}

/** shop's apps (#975); [] puts back the one default app. */
async function seedApps(apps: { id: string; slug: string; name: string }[]) {
  const res = await fetch(`${IDENTITY}/__fake/apps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apps }) });
  expect(res.status).toBe(204);
}

async function queryDown(down: boolean) {
  await fetch(`${IDENTITY}/__fake/query-down`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "shop", down }),
  });
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next = PAGE) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

const grid = (page: Page) => page.getByRole("grid", { name: "Requests" });
const bodyRows = (page: Page) => grid(page).locator(".exl-body [role=row]");
const rowAt = (page: Page, i: number) => grid(page).locator(`[data-index="${i}"]`);
const footer = (page: Page) => page.locator(".exl-foot p");
const live = (page: Page) => page.getByRole("toolbar", { name: "Explore actions" }).getByRole("button", { name: "Live" });
const bar = (page: Page) => page.getByRole("combobox", { name: "Filter requests" });
const chips = (page: Page) => page.getByRole("list", { name: "Active filters" }).getByRole("listitem");
const drawer = (page: Page) => page.getByRole("dialog", { name: "Request details" });
const facts = (page: Page) => drawer(page).getByRole("complementary", { name: "Request facts" });
const filterParams = (page: Page) => new URL(page.url()).searchParams.getAll("filter");
/** The known fault of a shared control, on main-sandbox too: the Live button, the Traces explorer's too, shows "Paused" and is still named "Live". */
const KNOWN_A11Y = ["label-content-name-mismatch: .exr-live"];
/** Serious and critical axe findings in the page, but the known one. */
async function seriousA11y(page: Page): Promise<string[]> {
  // The table fades while a new read is on its way; its colours are checked at rest.
  await expect(page.locator(".exr-data")).not.toHaveAttribute("aria-busy", /./);
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished)));
  const { violations } = await new AxeBuilder({ page }).include("main").analyze();
  return violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)
    .filter((b) => !KNOWN_A11Y.includes(b));
}
async function pickRange(page: Page, name: string) {
  await page.getByRole("group", { name: "Page filters" }).getByRole("button", { name: /^Time range/ }).click();
  await page.getByRole("dialog", { name: "Time range" }).getByRole("radio", { name }).click();
}

// The width the design draws Explore at, where every default column fits.
test.use({ viewport: { width: 1440, height: 900 } });

test.afterEach(async () => {
  await queryDown(false);
  await seed(null);
  await seedApps([]);
});

test("shows each request's time, status, method, path, latency, consumer and size", async ({ page }) => {
  await seed(ROWS);
  await signIn(page);
  await expect(page.getByRole("heading", { level: 1, name: /^API requests/ })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Explore" })).toHaveAttribute("aria-current", "page");

  await expect(grid(page).getByRole("columnheader")).toHaveText(["Status class", "Time (UTC)", "Status", "Method", "Endpoint", "Latency", "Consumer", "Size"]);
  await expect(bodyRows(page)).toHaveCount(3);
  await expect(rowAt(page, 0).getByRole("gridcell")).toHaveText(["", /^\d\d [A-Z][a-z]{2} \d\d \d\d:\d\d:\d\d$/, "200", "GET", "/orders/1000", "42 ms", "Acme Corp", "1.2 KB"]);
  await expect(rowAt(page, 1).getByRole("gridcell")).toHaveText(["", /\d\d:\d\d:\d\d$/, "502", "POST", "/charge", "2.48 s", "–", "88 B"]);
  await expect(rowAt(page, 2).getByRole("gridcell")).toHaveText(["", /\d\d:\d\d:\d\d$/, "404", "GET", /^\/orders\/1002/, "640 ms", "c_beta", "0 B"]);
  // The status class dot is named for assistive tech, not only coloured.
  await expect(rowAt(page, 1).getByRole("gridcell").first()).toHaveAccessibleName("502 Bad Gateway");
  await expect(rowAt(page, 0).locator("time")).toHaveAttribute("datetime", String(ROWS[0].timestamp));
  await expect(footer(page)).toHaveText("Showing 3 of 3 requests");

  // Status and latency carry meaning in color and in words: 4xx and 5xx differ, slow and frustrated differ.
  const color = (el: ReturnType<typeof rowAt>) => el.evaluate((e) => getComputedStyle(e).color);
  const badge = (i: number) => rowAt(page, i).locator(".exl-status");
  expect(await color(badge(2))).not.toBe(await color(badge(1)));
  expect(await color(badge(0))).not.toBe(await color(badge(1)));
  expect(await rowAt(page, 1).locator("[class*='exl-lat--']").getAttribute("class")).not.toBe(await rowAt(page, 2).locator("[class*='exl-lat--']").getAttribute("class"));
  await expect(rowAt(page, 1).locator(".exl-lat--frustrated")).toHaveAttribute("title", "Slower than 2 s");

  expect(await seriousA11y(page)).toEqual([]);
});

test("renders the first 100 rows virtualised, scrolls them at frame rate and loads the next ones at the end", async ({ page }) => {
  await seed(Array.from({ length: 200 }, (_, i) => row(i, { timestamp: ago(i + 1) })));
  await signIn(page);
  await expect(grid(page)).toHaveAttribute("aria-rowcount", "101");
  // Only the rows in view (plus overscan) are in the DOM.
  const rendered = await bodyRows(page).count();
  expect(rendered).toBeGreaterThan(5);
  expect(rendered).toBeLessThan(60);

  // Scroll through the loaded rows over ~1 s, a step per frame, timing each frame.
  const frames = await grid(page).evaluate(async (el) => {
    const times: number[] = [];
    const max = el.scrollHeight - el.clientHeight;
    let last = performance.now();
    for (let i = 1; i <= 60; i++) {
      el.scrollTop = (max * i) / 60;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const t = performance.now();
      times.push(t - last);
      last = t;
    }
    return times.sort((a, b) => a - b);
  });
  const median = frames[Math.floor(frames.length / 2)];
  const p95 = frames[Math.floor(frames.length * 0.95)];
  console.log(`request log scroll: median frame ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms over ${frames.length} frames`);
  expect(median).toBeLessThan(20);

  // Near the end the next page comes, once.
  await expect(grid(page)).toHaveAttribute("aria-rowcount", "201");
  await expect(footer(page)).toHaveText("Showing 200 of 200 requests");
  await grid(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(rowAt(page, 199)).toBeVisible();
  await expect(rowAt(page, 0)).toHaveCount(0);
  expect(await bodyRows(page).count()).toBeLessThan(60);
});

test("moves between rows with the keyboard, opens one with Enter, and leaves ⌘K to the switcher", async ({ page }) => {
  await seed(Array.from({ length: 80 }, (_, i) => row(i, { timestamp: ago(i + 1) })));
  await signIn(page);
  // One tab stop for the whole log: the first row.
  await expect(grid(page).locator('[role=row][tabindex="0"]')).toHaveCount(1);
  await rowAt(page, 0).focus();
  await page.keyboard.press("ArrowDown");
  await expect(rowAt(page, 1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rowAt(page, 0)).toBeFocused();
  await page.keyboard.press("End");
  await expect(rowAt(page, 79)).toBeFocused();
  await expect(rowAt(page, 79)).toBeInViewport();
  await page.keyboard.press("PageUp");
  await expect(grid(page).locator(":focus")).toHaveAttribute("data-index", /^[4-7]\d$/);
  await page.keyboard.press("Home");
  await expect(rowAt(page, 0)).toBeFocused();
  await expect(rowAt(page, 0)).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("Enter");
  await expect(drawer(page)).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get("id")).toBe("req_0");
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog", { name: "Switch scope" })).toBeVisible();
});

test("loads older rows as the end comes near, each once, and Live goes on at the top", async ({ page }) => {
  await seed(Array.from({ length: 230 }, (_, i) => row(i, { timestamp: ago(i + 1) })));
  await signIn(page);
  await expect(footer(page)).toHaveText("Showing 100 of 230 requests");
  await expect(live(page)).toHaveAttribute("aria-pressed", "true");
  // Scrolls the log to its end, as a person would, until the next page is there.
  const toEnd = async (shown: string) => {
    await grid(page).hover();
    await expect(async () => {
      await page.mouse.wheel(0, 20_000);
      await expect(footer(page)).toHaveText(shown, { timeout: 1000 });
    }).toPass();
  };
  await toEnd("Showing 200 of 230 requests");
  await toEnd("Showing 230 of 230 requests");
  await expect(grid(page)).toHaveAttribute("aria-rowcount", "231");
  await expect(live(page)).toHaveAttribute("aria-pressed", "true");
});

test("reads the log again every 10 s while live, and not while paused", async ({ page }) => {
  test.setTimeout(60_000);
  await seed(ROWS);
  await signIn(page);
  await expect(bodyRows(page)).toHaveCount(3);
  await expect(live(page)).toHaveAttribute("aria-pressed", "true");
  await expect(live(page)).toHaveText("Live");

  await seed([row(9, { timestamp: ago(1), raw_path: "/orders/new" }), ...ROWS]);
  await expect(bodyRows(page)).toHaveCount(4, { timeout: 13_000 });
  await expect(rowAt(page, 0).getByRole("gridcell").nth(4)).toHaveText("/orders/new");

  await live(page).click();
  await expect(live(page)).toHaveAttribute("aria-pressed", "false");
  await expect(live(page)).toHaveText("Paused");
  await seed([row(10, { timestamp: ago(0), raw_path: "/orders/newer" }), row(9, { timestamp: ago(1), raw_path: "/orders/new" }), ...ROWS]);
  await page.waitForTimeout(11_500);
  await expect(bodyRows(page)).toHaveCount(4);
  await live(page).click();
  await expect(live(page)).toHaveAttribute("aria-pressed", "true");
  await expect(bodyRows(page)).toHaveCount(5, { timeout: 13_000 });
});

test("switches the time range, kept in the URL, which pauses Live", async ({ page }) => {
  await seed(ROWS);
  await signIn(page);
  const range = page.getByRole("group", { name: "Page filters" }).getByRole("button", { name: /^Time range/ });
  await expect(range).toHaveAccessibleName("Time range: Last 24 hours");
  await pickRange(page, "Last 1 hour");
  await page.waitForURL((u) => u.searchParams.get("range") === "1h");
  // The button words the hour as 60 minutes, though the menu says 1 hour.
  await expect(range).toHaveAccessibleName(/^Time range: Last (1 hour|60 minutes)$/);
  await expect(bodyRows(page)).toHaveCount(3);
  await expect(live(page)).toHaveAttribute("aria-pressed", "false");
  await pickRange(page, "Last 10 minutes");
  await page.waitForURL((u) => u.searchParams.get("range") === "10m");
  await expect(bodyRows(page)).toHaveCount(1);
});

test("says so when there are no requests in the range", async ({ page }) => {
  await seed([]);
  await signIn(page, `${PAGE}?range=3h`);
  await expect(page.getByRole("status").filter({ hasText: "No requests in the last 3 hours" })).toBeVisible();
  await expect(page.getByText("Once your app reports requests through the SDK, they show up here within seconds.")).toBeVisible();
  await expect(grid(page)).toHaveCount(0);
});

test("says so when the query API cannot answer, with a way to try again", async ({ page }) => {
  await seed(ROWS);
  await queryDown(true);
  await signIn(page);
  const notice = page.getByText("We couldn’t load requests just now.");
  await expect(notice).toBeVisible();
  await queryDown(false);
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(bodyRows(page)).toHaveCount(3);
});

test("keeps the rows it has when a live read fails", async ({ page }) => {
  await seed(ROWS);
  await signIn(page);
  await expect(bodyRows(page)).toHaveCount(3);
  await queryDown(true);
  await expect(page.getByRole("status").filter({ hasText: "Couldn’t refresh. These are the last rows we read." })).toBeVisible({ timeout: 13_000 });
  await expect(bodyRows(page)).toHaveCount(3);
});

test("fits a phone without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seed(ROWS);
  await signIn(page);
  await expect(bodyRows(page)).toHaveCount(3);
  const overflow = await page.locator(".app-main").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("filters from a deep link, edits them in the bar and keeps them in the URL", async ({ page }) => {
  await seed(ROWS);
  // An older link's filters still apply, rewritten as conditions.
  await signIn(page, `${PAGE}?range=6h&method=POST&status=5xx`);
  await expect(chips(page)).toHaveText([/^Method\s*=\s*POST$/, /^Status\s*=\s*5xx$/]);
  await expect.poll(() => filterParams(page)).toEqual(["method:eq:POST", "status:eq:5xx"]);
  expect(new URL(page.url()).searchParams.get("range")).toBe("6h");
  await expect(bodyRows(page)).toHaveCount(1);
  await expect(rowAt(page, 0).getByRole("gridcell").nth(4)).toHaveText("/charge");
  await expect(footer(page)).toHaveText("Showing 1 of 1 request");

  // The live read keeps the same filters: a new GET row does not show up.
  await seed([row(9, { timestamp: ago(1), raw_path: "/orders/new" }), ...ROWS]);
  await page.waitForTimeout(11_000);
  await expect(bodyRows(page)).toHaveCount(1);

  // A chip opens its values, with their counts under the other filters; Esc closes them.
  await page.getByRole("button", { name: "Edit filter: Method = POST" }).click();
  await expect(page.getByRole("listbox", { name: "Values" }).getByRole("option", { name: /^POST/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox", { name: "Values" })).toHaveCount(0);

  // The URL is replaced, not added to, as filters change; a reload of it shows the same view.
  await page.reload();
  await expect(chips(page)).toHaveText([/^Method\s*=\s*POST$/, /^Status\s*=\s*5xx$/]);
  await expect(bodyRows(page)).toHaveCount(1);

  // Removing a chip clears that filter only; Clear clears every one.
  await page.getByRole("button", { name: "Remove filter: Method is POST" }).click();
  await expect.poll(() => filterParams(page)).toEqual(["status:eq:5xx"]);
  await expect(bodyRows(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect.poll(() => filterParams(page)).toEqual([]);
  await expect(chips(page)).toHaveCount(0);
  await expect(bodyRows(page)).toHaveCount(4);

  expect(await seriousA11y(page)).toEqual([]);
});

test("the filter bar takes a field from the keyboard and suggests endpoints and consumers", async ({ page }) => {
  await seed(ROWS);
  const endpoint = (method: string, path: string) => ({ app_id: SHOP, method, path, requests: 1, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 1, p95_ms: 1 });
  await post("/__fake/traffic", { project: "shop", envs: { "": { summary: {}, points: [], endpoints: [endpoint("GET", "/orders/{id}"), endpoint("POST", "/charge")] } } });
  await post("/__fake/consumers", {
    project: "shop",
    consumers: [
      { consumer_id: "c_acme", consumer_name: "Acme Corp", consumer_group: "", requests: 2 },
      { consumer_id: "c_beta", consumer_name: "", consumer_group: "", requests: 1 },
    ],
  });
  try {
    await signIn(page);
    await expect(bodyRows(page)).toHaveCount(3);
    // / focuses the bar; ↓ lists the fields, typing narrows them, Enter opens one.
    await page.keyboard.press("/");
    await expect(bar(page)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    const fields = page.getByRole("listbox", { name: "Fields" });
    await expect(fields.getByRole("option").first()).toHaveText("Endpoint");
    await page.keyboard.type("consu");
    // The fields that match, then the text as a search of the endpoint.
    await expect(fields.getByRole("option")).toHaveText(["Consumer", "Consumer group", "Endpoint contains “consu”"]);
    await page.keyboard.press("Enter");
    // Then how to compare it, then one of its values.
    await expect(page.getByRole("listbox", { name: "Operators" }).getByRole("option").first()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    const values = page.getByRole("listbox", { name: "Values" });
    await expect(values.getByRole("option", { name: /Acme Corp/ })).toBeVisible();
    await page.keyboard.type("acme");
    await expect(values.getByRole("option", { name: /Acme Corp/ })).toBeVisible();
    await values.getByRole("option", { name: /Acme Corp/ }).click();
    await expect.poll(() => filterParams(page)).toEqual(["consumer:eq:c_acme"]);
    await expect(chips(page)).toHaveText([/^Consumer\s*=\s*Acme Corp$/]);
    await expect(bodyRows(page)).toHaveCount(1);
    await expect(rowAt(page, 0).getByRole("gridcell").nth(6)).toHaveText("Acme Corp");

    // The Endpoint field suggests the project's routes; a route filters by its template.
    await page.getByRole("button", { name: /^Remove filter: Consumer/ }).click();
    await expect.poll(() => filterParams(page)).toEqual([]);
    await bar(page).click();
    await page.getByRole("listbox", { name: "Fields" }).getByRole("option", { name: "Endpoint" }).click();
    const operators = page.getByRole("listbox", { name: "Operators" });
    if (await operators.isVisible()) await operators.getByRole("option").first().click();
    const routes = page.getByRole("listbox", { name: "Values" });
    await expect(routes.getByRole("option", { name: /\/charge/ }).first()).toBeVisible();
    await routes.getByRole("option", { name: /\/charge/ }).first().click();
    await expect.poll(() => filterParams(page).some((f) => f.startsWith("path:") && f.endsWith("/charge"))).toBe(true);
    await expect(bodyRows(page)).toHaveCount(1);
    await expect(rowAt(page, 0).getByRole("gridcell").nth(4)).toHaveText("/charge");
  } finally {
    await post("/__fake/traffic", { project: "shop", envs: {} });
    await post("/__fake/consumers", { project: "shop", consumers: [] });
  }
});

test("the chart's levels, the sidebar and the environment select filter; each row's class has its own colour; light and dark pass axe", async ({ page }) => {
  await seed(ROWS, ["production", "staging"]);
  await signIn(page);
  await expect(bodyRows(page)).toHaveCount(3);

  // Each row's status class has its own dot colour, beside the code itself.
  const dot = (i: number) => rowAt(page, i).locator(".exl-dot").evaluate((el) => getComputedStyle(el).backgroundColor);
  const [ok, failed, warned] = [await dot(0), await dot(1), await dot(2)];
  expect(new Set([ok, failed, warned]).size).toBe(3);

  // The chart's legend filters by level and keeps the other levels' counts.
  const levels = page.getByRole("region", { name: "Requests over time" }).getByRole("group", { name: "Filter by level" });
  const counts = [/^Success\s*1$/, /^Warning\s*1$/, /^Error\s*1$/];
  await expect(levels.getByRole("button")).toHaveText(counts);
  await levels.getByRole("button", { name: /^Error/ }).click();
  await expect.poll(() => filterParams(page)).toEqual(["level:eq:error"]);
  await expect(bodyRows(page)).toHaveCount(1);
  await expect(levels.getByRole("button", { name: /^Error/ })).toHaveAttribute("aria-pressed", "true");
  await expect(levels.getByRole("button")).toHaveText(counts);
  await levels.getByRole("button", { name: /^Error/ }).click();
  await expect.poll(() => filterParams(page)).toEqual([]);

  // The sidebar filters the same set.
  const facets = page.getByRole("region", { name: "Filters", exact: true });
  await facets.getByRole("checkbox", { name: "POST" }).click();
  await expect.poll(() => filterParams(page)).toEqual(["method:eq:POST"]);
  await expect(bodyRows(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(bodyRows(page)).toHaveCount(3);

  // The environment select applies at once.
  await page.getByRole("button", { name: "Environment: All environments" }).click();
  await page.getByRole("dialog", { name: "Environments" }).getByRole("checkbox", { name: /^production/ }).click();
  await expect.poll(() => filterParams(page)).toEqual(["env:eq:production"]);
  await page.keyboard.press("Escape");

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await page.goto(`${PAGE}?filter=level:eq:error&filter=level:eq:warning`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(bodyRows(page)).toHaveCount(2);
    expect(await seriousA11y(page), theme).toEqual([]);
  }
});

test("says so when no request matches the filters, with a way to clear them", async ({ page }) => {
  await seed(ROWS);
  await signIn(page, `${PAGE}?filter=${encodeURIComponent("path:eq:/nowhere")}`);
  const status = page.getByRole("status").filter({ hasText: "No requests match these filters" });
  await expect(status).toBeVisible();
  await status.getByRole("button", { name: "Clear filters" }).click();
  await expect.poll(() => filterParams(page)).toEqual([]);
  await expect(bodyRows(page)).toHaveCount(3);
});

test("filters by app, names each row's app and keeps the app in the URL", async ({ page }) => {
  const BILLING = "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b";
  await seedApps([
    { id: SHOP, slug: "shop", name: "Shop" },
    { id: BILLING, slug: "billing", name: "Billing" },
  ]);
  await seed(
    [
      row(0),
      row(1, { id: "req-billing", app_id: BILLING, method: "POST", path: "/invoices", raw_path: "/invoices", environment: "staging" }),
      row(2, { app_id: "00000000-0000-4000-8000-000000000000" }),
    ],
    ["production", "staging"],
  );
  await signIn(page);

  // The App column names the app (never its id); with two environments the Env column shows too.
  await expect(grid(page).getByRole("columnheader")).toHaveText(["Status class", "Time (UTC)", "Status", "Method", "Endpoint", "App", "Env", "Latency", "Consumer", "Size"]);
  await expect(bodyRows(page)).toHaveCount(3);
  await expect(rowAt(page, 0).getByRole("gridcell").nth(5)).toHaveText("Shop");
  await expect(rowAt(page, 1).getByRole("gridcell").nth(5)).toHaveText("Billing");
  await expect(rowAt(page, 1).getByRole("gridcell").nth(6)).toHaveText("staging");
  // An app the project no longer lists is a dash, not an id.
  await expect(rowAt(page, 2).getByRole("gridcell").nth(5)).toHaveText("–");
  await expect(grid(page)).not.toContainText(BILLING);

  // The App select lists the project's apps and applies at once.
  await page.getByRole("button", { name: "App: All apps" }).click();
  await page.getByRole("dialog", { name: "Apps" }).getByRole("checkbox", { name: /^Billing/ }).click();
  await expect.poll(() => filterParams(page)).toEqual([`app:eq:${BILLING}`]);
  await page.keyboard.press("Escape");
  await expect(bodyRows(page)).toHaveCount(1);
  await expect(rowAt(page, 0).getByRole("gridcell").nth(4)).toHaveText("/invoices");

  // The request drawer names the app too.
  await rowAt(page, 0).click();
  await expect(facts(page)).toContainText("AppBilling");
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);

  // The URL round-trips the filter: a fresh load of the link reproduces it.
  await page.goto(page.url());
  await expect(bodyRows(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "App: Billing" })).toBeVisible();

  expect(await seriousA11y(page)).toEqual([]);
});

// T9 (Figma 709:82506): the request drawer opens the request's trace ---------------------------------

test("a request with a trace ID opens its trace from the facts, and Back returns to the request", async ({ page }) => {
  await seed(ROWS);
  await post("/__fake/traces", { rows: [{ trace_id: ROWS[0].trace_id, start: ROWS[0].timestamp, duration_ms: 42, root_status_code: 200, method: "GET", path: "/orders/{id}", services: ["shop"], app_ids: [SHOP] }] });
  try {
    await signIn(page, `${PAGE}?id=req_0`);
    await expect(drawer(page)).toBeVisible();
    const open = facts(page).getByRole("link", { name: "Open trace" });
    // The request's time is the trace's start hint, and survives the URL's encoding; no span is picked.
    const href = new URL((await open.getAttribute("href")) ?? "", "http://x");
    expect(href.pathname).toBe(`/project/shop/traces/${ROWS[0].trace_id}`);
    expect(Object.fromEntries(href.searchParams)).toEqual({ start: String(ROWS[0].timestamp) });
    await expect(facts(page)).toContainText(String(ROWS[0].trace_id));

    // Copy and the request's trace filter stay in the Request tab.
    await drawer(page).getByRole("button", { name: "Actions for Trace ID" }).click();
    const menu = page.getByRole("menu", { name: "Actions for Trace ID" });
    await expect(menu.getByRole("menuitem", { name: "Show this trace’s requests" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Copy trace id" })).toBeVisible();
    await page.keyboard.press("Escape");

    // From the keyboard: focus it and press Enter.
    await open.focus();
    await expect(open).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.pathname === `/project/shop/traces/${ROWS[0].trace_id}`);
    expect(new URL(page.url()).searchParams.get("start")).toBe(ROWS[0].timestamp);
    const id = String(ROWS[0].trace_id);
    await expect(page.getByRole("heading", { level: 1, name: `Trace ${id.slice(0, 8)}…${id.slice(-6)}` })).toBeVisible();

    await page.goBack();
    await page.waitForURL((u) => u.pathname === PAGE && u.searchParams.get("id") === "req_0");
    await expect(drawer(page)).toBeVisible();
    await expect(facts(page).getByRole("link", { name: "Open trace" })).toBeVisible();
  } finally {
    await post("/__fake/traces", {});
  }
});

test("a request without a trace ID has no Open trace", async ({ page }) => {
  await seed([row(0, { trace_id: "" }), ...ROWS.slice(1)]);
  await signIn(page, `${PAGE}?id=req_0`);
  await expect(drawer(page)).toBeVisible();
  await expect(facts(page)).toContainText("Trace ID");
  await expect(facts(page).getByRole("link", { name: "Open trace" })).toHaveCount(0);
  // Another request of the list, with one, has it.
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => new URL(page.url()).searchParams.get("id")).toBe("req_1");
  await expect(facts(page).getByRole("link", { name: "Open trace" })).toBeVisible();
});
