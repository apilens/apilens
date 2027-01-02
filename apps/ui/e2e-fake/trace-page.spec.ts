// One trace's page against the fake identity (e2e-fake/fake-identity.ts), whose traces are in
// e2e-fake/fake-trace.ts: `/__fake/trace` seeds them, makes a read fail or wait, and lists the reads
// it answered. The details of a span and of a log are in trace-details.spec.ts. No email is sent here.
import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";
import { type FakeOneTrace, type FakeTraceSpan, type OneTraceRead, type OneTraceSeed, SPAN, TRACE_ID, TRACE_START, after, chargeTrace, sid } from "./fake-trace.ts";

const IDENTITY = "http://localhost:18080";
const TRACES = "/project/shop/traces";
const PAGE = `${TRACES}/${TRACE_ID}`;
const START = `start=${encodeURIComponent(TRACE_START)}`;
const DAY = 86_400_000;
const CHARGE = chargeTrace();
const UNNAMED = "Trace 4bf92f35…0e4736";

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
  return res;
};
const seed = (s: OneTraceSeed) => post("/__fake/trace", s);
const one = (t: Partial<FakeOneTrace>, more: Omit<OneTraceSeed, "traces"> = {}) => seed({ traces: [{ trace_id: TRACE_ID, ...t }], ...more });
/** The start times of one read since the last seed; undefined is every stored day. */
async function reads(read: OneTraceRead): Promise<(string | undefined)[]> {
  const all = (await (await fetch(`${IDENTITY}/__fake/trace`)).json()) as { reads: { read: string; query: Record<string, string> }[] };
  return all.reads.filter((r) => r.read === read).map((r) => r.query.start);
}

async function signIn(page: Page, next = "/project/shop/dependencies", options: Record<string, unknown> = {}) {
  const { code } = (await (await post("/__fake/handoff", { next, ...options })).json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`, { waitUntil: "commit" });
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname, { waitUntil: "commit" });
}
const open = (page: Page, query = "") => page.goto(`${PAGE}${query ? `?${query}` : ""}`, { waitUntil: "commit" });

const title = (page: Page) => page.getByRole("heading", { level: 1 });
const badge = (page: Page) => page.locator(".trp-head h1 + .ah-badge");
const facts = async (page: Page) => Object.fromEntries(await page.locator(".trp-facts > div").evaluateAll((all) => all.map((d) => [d.querySelector("dt")?.textContent, d.querySelector("dd > span")?.textContent])));
const rows = (page: Page) => page.getByRole("treeitem");
const row = (page: Page, name: string | RegExp) => page.getByRole("treeitem", { name });
const names = (page: Page) => rows(page).locator(".trw-text");
const bones = (page: Page) => page.getByRole("group", { name: "Loading spans" });
const box = (page: Page) => page.locator(".ps-box");
const notice = (page: Page) => page.locator(".trp-notice.ob-notice--info");
const found = (page: Page) => page.locator(".trp-notice.ob-notice--warn");
/** Opens or closes a row. */
const toggle = (at: Locator) => at.locator(".trw-open").click();
/** Picks a row by its name: an open panel covers the rest of it. */
const pick = (at: Locator) => at.click({ position: { x: 200, y: 15 } });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const explore = (page: Page) => page.getByRole("link", { name: "Open request in Explore" });
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

/** The rows of the charge as it opens. A query is named by its verb and table; its row's label keeps the full name. */
const TREE = [
  "POST /v1/charges", "auth.verify_token", "customer.load_methods", "ledger.reserve_funds", "POST ledger.internal/v1/holds", "POST /v1/holds", "INSERT holds", "charges.create", "POST api.stripe.com/v1/charges",
  "ERROR CardDeclinedError: card_declined", "UPDATE holds", "SET idempotency", "INSERT charges", "INFO charge ch_3Qx saved as declined", "publish charges.settle", "respond",
];

// The size of the design's frames: the details stand beside the waterfall, not over it.
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(() => seed({ traces: [CHARGE] }));
// Every spec shares one fake server: put back what this one changed.
test.afterEach(async () => {
  await seed({});
  await post("/__fake/requests", { project: "shop", rows: null });
});

test("1. each part of the page shows as soon as it is known", async ({ page }) => {
  await signIn(page);
  await seed({ traces: [CHARGE], delay_ms: { summary: 1500, spans: 3000 } });
  await open(page);
  await expect(title(page)).toHaveText(UNNAMED);
  await expect(page.locator(".trp-facts")).toHaveAttribute("aria-busy", "true");
  await expect(bones(page)).toBeVisible();

  await expect(title(page)).toHaveText("POST /v1/charges");
  await expect(bones(page)).toBeVisible();
  await expect(names(page)).toHaveText(TREE);
  await expect(bones(page)).toHaveCount(0);
  await expect(badge(page)).toHaveText("500");
  expect(await facts(page)).toEqual({
    Duration: "2.41 s", Spans: "38", "Failed spans": "3", Logs: "2", Database: "1.29 s, 27 calls", HTTP: "895 ms, 2 calls", Services: "ledger, payments-api", Consumer: "acme-mobile", Environment: "production", Started: "27 Dec 14:58:13", "Trace ID": "4bf92f35…0e4736",
  });
  await expect(page.locator(".trw-head__line span")).toHaveText(["0", "500 ms", "1 s", "1.5 s", "2 s"]);
  await expect(row(page, /^POST \/v1\/charges, payments-api, starts at 0 ms, takes 2.41 s, failed$/)).toHaveAttribute("aria-level", "1");
  // The row shows the short name; its label and its tooltip have the full one and the service.
  await expect(row(page, /^INSERT INTO holds, ledger,/).locator(".trw-text")).toHaveAttribute("title", "INSERT INTO holds · ledger");
  await expect(row(page, /^charges.create,/).locator(".ah-badge")).toHaveText("Failed");
  // Its exception is right below it as a log, so no badge repeats it.
  await expect(row(page, /^POST api.stripe.com/).locator(".ah-badge")).toHaveText("Failed");
  expect([await reads("summary"), await reads("spans")]).toEqual([[undefined], [undefined]]);

  // With only the summary slow, the rows show at once without a start time, and after it with one.
  await seed({ traces: [CHARGE], delay_ms: { summary: 2500 } });
  await open(page);
  await expect(names(page).first()).toHaveText("POST /v1/charges");
  await expect(title(page)).toHaveText(UNNAMED);
  await expect(row(page, /^customer.load_methods,/)).toHaveAttribute("aria-expanded", "true");
  await expect(title(page)).toHaveText("POST /v1/charges");
  // The finding came after the rows: it adds its badge, and closes nothing.
  await expect(row(page, /^customer.load_methods,/).locator(".ah-badge")).toHaveText("24 spans, N+1");
  await expect(row(page, /^customer.load_methods,/)).toHaveAttribute("aria-expanded", "true");

  await seed({ traces: [CHARGE], delay_ms: { summary: 2000 } });
  await open(page, START);
  await expect.poll(() => reads("spans")).toEqual([TRACE_START]);
  await page.waitForTimeout(500);
  await expect(bones(page)).toBeVisible();
  await expect(names(page)).toHaveText(TREE);
  await expect(title(page)).toHaveText("POST /v1/charges");
});

test("2. a job and a trace of neither kind have their own title, and no request to open", async ({ page }) => {
  await signIn(page);
  const span = (name: string, status = "ok"): FakeTraceSpan => ({ span_id: sid(1), name, status, start: TRACE_START, duration_ms: 1200, service_name: "worker" });
  await one({ spans: [span("run")], attribution: { kind: "job", job_name: "send-invoices" } });
  await open(page);
  await expect(title(page)).toHaveText("send-invoices");
  // Only a request has a status code, and nothing failed.
  await expect(badge(page)).toHaveText("–");
  await expect(explore(page)).toHaveCount(0);
  await one({ spans: [span("poll queue", "error")] });
  await open(page);
  await expect(title(page)).toHaveText("poll queue");
  await expect(badge(page)).toHaveText("Error");
  await expect(explore(page)).toHaveCount(0);
});

test("3. a failed part leaves the other on screen, and only both together empty the page", async ({ page }) => {
  await signIn(page);
  await seed({ traces: [CHARGE], fail: ["summary"] });
  await open(page);
  await expect(names(page).first()).toHaveText("POST /v1/charges");
  await expect(title(page)).toHaveText(UNNAMED);
  await expect(page.locator(".trp-head").getByRole("alert")).toContainText("Couldn’t load the summary.");

  await seed({ traces: [CHARGE], fail: ["spans"] });
  await open(page);
  await expect(box(page)).toContainText("Couldn’t load the spans");
  await expect(box(page)).toContainText("The trace’s summary is still correct. Try again in a moment.");
  await expect(title(page)).toHaveText("POST /v1/charges");

  await seed({ traces: [CHARGE], fail: ["summary", "spans"] });
  await open(page);
  await expect(box(page)).toContainText("Couldn’t load this trace");
  await expect(page.locator(".trp-facts, .trp-head__error")).toHaveCount(0);

  // A limited summary that counts spans, whose rows are gone by the time they are read.
  await seed({ traces: [CHARGE], fail: ["summary:whole"] });
  await page.route("**/spans?*", (r) => r.fulfill({ status: 404, json: { ok: false, code: "not_found" } }));
  await open(page, START);
  await expect(box(page)).toContainText("Couldn’t load the spans");
  await page.unroute("**/spans?*");

  // Without the summary nobody knows whether a request was kept.
  await seed({ fail: ["summary"] });
  await open(page);
  await expect(box(page)).toContainText("Couldn’t load this trace");
});

test("4. Try again reads only what failed", async ({ page }) => {
  await signIn(page);
  const retry = () => button(page, "Try again").click();
  await seed({ traces: [CHARGE], fail: ["summary"] });
  await open(page);
  // Without the findings, nothing closes the group of queries.
  await expect(row(page, /^customer.load_methods,/)).toHaveAttribute("aria-expanded", "true");
  await expect(button(page, "Try again")).toBeVisible();
  await seed({ traces: [CHARGE] });
  await retry();
  await expect(title(page)).toHaveText("POST /v1/charges");
  expect([await reads("summary"), await reads("spans")]).toEqual([[undefined], []]);

  await seed({ traces: [CHARGE], fail: ["spans"] });
  await open(page);
  await expect(box(page)).toBeVisible();
  await seed({ traces: [CHARGE] });
  await retry();
  await expect(names(page)).toHaveText(TREE);
  expect([await reads("summary"), await reads("spans")]).toEqual([[], [undefined]]);

  for (const down of [{ traces: [CHARGE], fail: ["summary", "spans"] }, { fail: ["summary"] }] satisfies OneTraceSeed[]) {
    await seed(down);
    await open(page);
    await expect(box(page)).toContainText("Couldn’t load this trace");
    await seed({ traces: [CHARGE] });
    await retry();
    await expect(title(page)).toHaveText("POST /v1/charges");
    await expect(names(page).first()).toHaveText("POST /v1/charges");
    expect([await reads("summary"), await reads("spans")]).toEqual([[undefined], [undefined]]);
  }
});

test("5. a trace that is not stored says so, and a malformed id is not found", async ({ page }) => {
  await signIn(page);
  await seed({});
  await open(page);
  await expect(box(page)).toContainText("This trace isn’t stored");
  await expect(box(page)).toContainText("It may be older than your project keeps traces, or the link may be wrong.");
  await expect(title(page)).toHaveText(UNNAMED);
  await box(page).getByRole("link", { name: "Back to traces" }).click();
  await page.waitForURL((url) => url.pathname === TRACES);
  await open(page);
  await expect(box(page)).toBeVisible();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Traces" }).click();
  await page.waitForURL((url) => url.pathname === TRACES);
  expect((await page.goto(`${TRACES}/${TRACE_ID.slice(1)}`))?.status()).toBe(404);
});

test("6. a request without spans or logs says why, with its totals", async ({ page }) => {
  await signIn(page);
  const deps = (estimated: boolean) => ({ estimated, truncated: false, spans: 0, groups: [{ kind: "db", system: "postgresql", target: "", operation: "", calls: 4, errors: 0, total_ms: 61, max_ms: 20 }, { kind: "http", system: "http", target: "", operation: "", calls: 1, errors: 0, total_ms: 96, max_ms: 96 }] });
  const request = { ...CHARGE.requests[0], status_code: 200, response_time_ms: 184, sampled: false };
  await one({ requests: [{ ...request, deps: deps(false) }] });
  await open(page, START);
  await expect(box(page)).toContainText("Only the request was kept");
  await expect(box(page)).toContainText("This request was sampled out. The totals above are still exact.");
  await expect(badge(page)).toHaveText("200");
  expect(await facts(page)).toEqual({ Duration: "184 ms", Database: "61 ms, 4 calls", HTTP: "96 ms, 1 call", Consumer: "acme-mobile", Environment: "production", Started: "27 Dec 14:58:13", "Trace ID": "4bf92f35…0e4736" });
  await expect(explore(page)).toHaveCount(1);
  await expect(box(page).getByRole("link", { name: "Open request in Explore" })).toBeVisible();

  for (const [counted, database] of [[deps(true), "≥ 61 ms, 4 calls"], [null, "Not known"]] as const) {
    await one({ requests: [{ ...request, deps: counted }] });
    await open(page);
    await expect(box(page).locator(".ps-box__text")).toHaveText("This request was sampled out.");
    expect((await facts(page)).Database).toBe(database);
  }
  await one({ requests: [{ ...request, sampled: true }] });
  await open(page);
  await expect(box(page).locator(".ps-box__text")).toHaveText("No spans were stored for this request.");

  for (const more of [{ delay_ms: { spans: 4000 } }, { fail: ["spans"] }] satisfies Omit<OneTraceSeed, "traces">[]) {
    await one({ requests: [request] }, more);
    await open(page);
    await expect(box(page)).toContainText("Only the request was kept", { timeout: 3000 });
  }
});

test("7. a trace without its first span, and one of logs only, show what there is", async ({ page }) => {
  await signIn(page);
  const kept = new Set<string>([SPAN.create, SPAN.stripe, SPAN.update, SPAN.idempotency, SPAN.insert, SPAN.publish, SPAN.respond]);
  await one({ ...CHARGE, spans: CHARGE.spans.filter((s) => kept.has(s.span_id)), findings: [] });
  await open(page);
  await expect(notice(page)).toHaveText("Part of this trace is missing: the span that started it wasn’t stored. Times cover only the spans shown.");
  await expect(names(page)).toHaveText(["Start of trace not stored", ...TREE.slice(7)]);
  await expect(badge(page)).toHaveCount(0);
  expect((await facts(page)).Duration).toBe("≥ 1.17 s");
  await row(page, "Start of trace not stored").click();
  await expect(rows(page)).toHaveCount(1);

  await one({ logs: [{ id: "YQ", timestamp: after(0), message: "queue empty" }, { id: "Yg", timestamp: after(900), level: "WARNING", message: "slow consumer" }] });
  await open(page);
  await expect(notice(page)).toHaveText("No spans were stored for this trace. Its logs are listed below.");
  await expect(names(page)).toHaveText(["INFO queue empty", "WARNING slow consumer"]);
  await expect(page.locator(".trw-bar")).toHaveCount(0);
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  expect(await facts(page)).toEqual({ Logs: "2", Environment: "production", Started: "27 Dec 14:58:13", "Trace ID": "4bf92f35…0e4736" });

  await one({ logs: [{ id: "YQ", timestamp: after(0), message: "queue empty" }], requests: [{ ...CHARGE.requests[0], sampled: false }] });
  await open(page);
  await expect(notice(page)).toHaveText("This request was sampled out, so only its logs are shown.");
});

test("8. a start time never hides a part of the trace without saying so", async ({ page }) => {
  await signIn(page);
  const LIMITED = "Showing only what was stored within a day of 27 Dec 14:58:13. There may be more. Load the whole trace";
  await open(page, START);
  await expect(names(page)).toHaveText(TREE);
  await expect(notice(page)).toHaveCount(0);
  expect([await reads("summary"), await reads("spans")]).toEqual([[undefined], [TRACE_START]]);

  // More spans three days later: the summary counts them, so the spans are read once more.
  const late: FakeTraceSpan = { span_id: sid(500), parent_span_id: SPAN.root, name: "retry charge", start: after(3 * DAY), duration_ms: 40 };
  const longer = { ...CHARGE, spans: [...CHARGE.spans, late] };
  await one(longer);
  await open(page, START);
  await expect(names(page)).toHaveText([...TREE, "retry charge"]);
  await expect(notice(page)).toHaveCount(0);
  expect(await reads("spans")).toEqual([TRACE_START, undefined]);

  await one(longer, { delay_ms: { "summary:whole": 6000 } });
  await open(page, START);
  await expect(notice(page)).toHaveText(LIMITED);
  await expect(names(page)).toHaveText(TREE);
  expect(await reads("summary")).toEqual([undefined, TRACE_START]);
  // The findings come first, so the group of queries is closed.
  await one(longer, { delay_ms: { spans: 500 } });
  await button(page, "Load the whole trace").click();
  await expect(names(page)).toHaveText([...TREE, "retry charge"]);
  await expect(notice(page)).toHaveCount(0);
  expect(param(page, "start")).toBeNull();
  expect([await reads("summary"), await reads("spans")]).toEqual([[undefined], [undefined]]);

  // Reading a failed summary again leaves the rows, and how they are shown, alone.
  await seed({ traces: [CHARGE], fail: ["summary"] });
  await open(page, START);
  await expect(rows(page).first()).toBeVisible();
  await toggle(row(page, /^charges.create,/));
  await expect(row(page, /^charges.create,/)).toHaveAttribute("aria-expanded", "false");
  await seed({ traces: [CHARGE], delay_ms: { summary: 1000 } });
  await button(page, "Try again").click();
  await expect(page.locator(".trp-facts")).toHaveAttribute("aria-busy", "true");
  await expect(rows(page).first()).toBeVisible();
  await expect(title(page)).toHaveText("POST /v1/charges");
  await expect(row(page, /^charges.create,/)).toHaveAttribute("aria-expanded", "false");
  await expect(notice(page)).toHaveCount(0);

  // Unless it counts more spans: then the whole trace is read, and opens like any other.
  const early: FakeTraceSpan = { ...late, span_id: sid(501), parent_span_id: "", name: "import", start: after(-3 * DAY) };
  const nested = { ...CHARGE, findings: [], spans: [early, ...CHARGE.spans.map((s) => (s.parent_span_id ? s : { ...s, parent_span_id: early.span_id }))] };
  await one(nested, { fail: ["summary"] });
  await open(page, START);
  await expect(names(page).first()).toHaveText("Start of trace not stored");
  await one(nested);
  await button(page, "Try again").click();
  await expect(names(page).first()).toHaveText("import");
  await expect(row(page, /^auth.verify_token,/)).toBeVisible();
  await expect(notice(page)).toHaveCount(0);

  // Near the start time there is only a request, but the spans that came later are found.
  await one({ requests: CHARGE.requests, spans: [{ ...late, parent_span_id: "" }] }, { delay_ms: { "summary:whole": 6000 } });
  await open(page, START);
  await expect(notice(page)).toHaveText(LIMITED);
  await expect(names(page)).toHaveText(["retry charge"]);
  await expect(box(page)).toHaveCount(0);

  // A second read that fails leaves the first answer.
  await one(longer, { fail: ["spans:whole"] });
  await open(page, START);
  await expect(notice(page)).toHaveText(LIMITED);
  await expect(names(page)).toHaveText(TREE);

  await seed({ traces: [CHARGE] });
  await open(page, `start=${encodeURIComponent("2026-06-01T00:00:00Z")}`);
  await expect(names(page)).toHaveText(TREE);
  await expect(notice(page)).toHaveCount(0);
});

test("9. a trace past the limits says how much is shown, and draws only the rows in view", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const spans = Array.from({ length: 14_212 }, (_, i): FakeTraceSpan => ({ span_id: sid(i + 1), parent_span_id: i ? sid(1) : "", name: i ? `step ${i}` : "import", start: after(i), duration_ms: 5 }));
  const logs = Array.from({ length: 3_100 }, (_, i) => ({ id: `bG9n${i}`, span_id: sid(1), timestamp: after(i), message: `line ${i}` }));
  await one({ spans, logs });
  await open(page);
  await expect(notice(page)).toHaveText("This trace is too large to show in full. You’re seeing the first 10,000 of 14,212 spans and the first 2,000 of 3,100 logs.");
  expect((await facts(page)).Spans).toBe("14,212");
  await expect(names(page).first()).toHaveText("import");
  expect(await rows(page).count()).toBeLessThan(100);
  await page.locator(".trw").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(row(page, /^step 9999,/)).toBeInViewport();
  expect(await rows(page).count()).toBeLessThan(100);
});

test("10. a link opens and marks its span, and Back and a reload keep it", async ({ page }) => {
  await signIn(page);
  const marked = page.locator('[role="treeitem"][aria-selected="true"]');
  await open(page, `${START}&span=${sid(120)}`);
  await expect(marked).toHaveCount(1);
  await expect(marked).toBeInViewport();
  // One of the 24 queries in a row of repeats, which opens for it.
  await expect(marked).toHaveAttribute("aria-level", "4");
  await page.locator(".trw").evaluate((el) => el.scrollTo(0, 0));
  await expect(row(page, /^customer.load_methods,/)).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, /^24 × SELECT payment_methods/)).toHaveAttribute("aria-expanded", "true");

  await open(page, "span=00000000deadbeef");
  await expect(names(page)).toHaveText(TREE);
  await expect(page.locator(".trw-line")).toHaveText("The linked span isn’t among the spans shown.");
  await open(page, "span=NOPE");
  await expect(names(page)).toHaveText(TREE);
  await expect(marked).toHaveCount(0);
  await expect(page.locator(".trw-line")).toHaveCount(0);

  await open(page, START);
  await pick(row(page, /^auth.verify_token,/));
  await expect(marked).toContainText("auth.verify_token");
  await expect.poll(() => [param(page, "start"), param(page, "span")]).toEqual([TRACE_START, SPAN.auth]);
  await pick(row(page, /^respond,/));
  await expect(marked).toContainText("respond");
  await page.goBack();
  await expect(marked).toContainText("auth.verify_token");
  expect(param(page, "span")).toBe(SPAN.auth);
  await page.reload();
  await expect(marked).toContainText("auth.verify_token");

  // Back from another page reads the trace again: neither its first summary nor a failure stays.
  const back = async () => {
    await page.locator(".trp-head").getByRole("link", { name: "Traces", exact: true }).click();
    await page.waitForURL((url) => url.pathname === TRACES);
    // The findings come first, so the group of queries is closed.
    await seed({ traces: [CHARGE], delay_ms: { spans: 500 } });
    await page.goBack();
    await expect(title(page)).toHaveText("POST /v1/charges");
    await expect.poll(async () => (await facts(page)).Spans).toBe("38");
    await expect(names(page)).toHaveText(TREE);
  };
  await one({ ...CHARGE, spans: CHARGE.spans.filter((s) => s.span_id === SPAN.auth), findings: [] });
  await open(page);
  await expect(notice(page)).toBeVisible();
  await back();
  await expect(notice(page)).toHaveCount(0);
  await seed({ traces: [CHARGE], fail: ["summary"] });
  await open(page);
  await expect(page.locator(".trp-head").getByRole("alert")).toBeVisible();
  await back();
});

test("11. rows open and close without a read", async ({ page }) => {
  await signIn(page);
  await open(page);
  await expect(names(page)).toHaveText(TREE);
  await seed({ traces: [CHARGE] });
  const queries = row(page, /^24 × SELECT payment_methods/);
  const query = row(page, /^SELECT payment_methods/);
  await toggle(row(page, /^customer.load_methods,/));
  // Repeats side by side are one row, which opens to each of them.
  await expect(queries.locator(".trw-count")).toHaveText("×24");
  await expect(query).toHaveCount(0);
  await toggle(queries);
  await expect(query.first()).toBeVisible();
  await toggle(queries);
  await expect(query).toHaveCount(0);
  await toggle(row(page, /^customer.load_methods,/));
  await expect(names(page)).toHaveText(TREE);
  // The first row closes the whole trace, and opens it as it was.
  await toggle(row(page, /^POST \/v1\/charges,/));
  await expect(names(page)).toHaveText(["POST /v1/charges"]);
  await toggle(row(page, /^POST \/v1\/charges,/));
  await expect(names(page)).toHaveText(TREE);
  expect([await reads("summary"), await reads("spans")]).toEqual([[], []]);
  expect(param(page, "span")).toBeNull();
});

test("12. a log stands under its span, and a span whose exception has no log says so itself", async ({ page }) => {
  await signIn(page);
  await open(page);
  await expect(names(page)).toHaveText(TREE);
  const call = row(page, /^POST api.stripe.com/);
  const log = row(page, /^Log, ERROR CardDeclinedError/);
  // The call has no spans of its own to open, so its log always shows.
  await expect(call).not.toHaveAttribute("aria-expanded", /./);
  await expect(log).toHaveAttribute("aria-level", "4");
  await expect(call.locator(".ah-badge")).toHaveText(["Failed"]);
  // Closing the span above takes both away.
  await toggle(row(page, /^charges.create,/));
  await expect(call).toHaveCount(0);
  await expect(log).toHaveCount(0);

  await one({ ...CHARGE, logs: [] });
  await open(page);
  await expect(names(page)).toHaveText(TREE.filter((n) => !/^(ERROR|INFO)/.test(n)));
  await expect(call.locator(".ah-badge")).toHaveText(["Failed", "Exception"]);

  // A log whose span is not stored stands beside the spans.
  await one({ ...CHARGE, logs: [{ ...CHARGE.logs[0], span_id: sid(999) }] });
  await open(page);
  await expect(log).toHaveAttribute("aria-level", "1");
});

test("13. findings are told in a notice and marked on their spans", async ({ page }) => {
  await signIn(page);
  await open(page);
  await expect(found(page)).toHaveText("N+1 query: SELECT payment_methods ran 24 times under customer.load_methods and took 452 ms.");
  await expect(row(page, /^customer.load_methods,/).locator(".ah-badge")).toHaveText("24 spans, N+1");
  await expect(row(page, /^customer.load_methods,/)).toHaveAttribute("aria-expanded", "false");

  const f = { issue_id: "", parent_span_id: SPAN.create, calls: 1, total_ms: 510, subject: "UPDATE holds SET status" };
  await one({
    ...CHARGE,
    findings: [
      ...CHARGE.findings,
      { ...f, detector: "slow_query", span_id: SPAN.update },
      { ...f, detector: "slow_query", span_id: SPAN.insert, calls: 2, total_ms: 1240, subject: "INSERT INTO charges" },
      { ...f, detector: "repeated_http_call", span_id: SPAN.stripe, calls: 11, total_ms: 900, subject: "POST /v1/charges" },
    ],
  });
  await open(page);
  await button(page, "Show 3 more").click();
  await expect(found(page).getByRole("listitem")).toHaveText([
    "Slow query: UPDATE holds SET status took 510 ms.",
    "Slow query: INSERT INTO charges ran 2 times under charges.create and took 1.24 s.",
    "Repeated call: POST /v1/charges ran 11 times under charges.create and took 900 ms.",
  ]);
  await expect(row(page, /^UPDATE holds/).locator(".ah-badge")).toHaveText("Slow query");
  await expect(row(page, /^charges.create,/).locator(".ah-badge")).toHaveText(["Failed", "11 repeated calls"]);
  await button(page, "Show less").click();
  await expect(found(page).getByRole("listitem")).toHaveCount(0);
});

test("14. the link and the trace id can be copied, and the request opens in Explore", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await post("/__fake/requests", { project: "shop", rows: [{ id: "cmVxLTE", timestamp: TRACE_START, method: "POST", path: "/v1/charges", raw_path: "/v1/charges", status_code: 500, response_time_ms: 2410, environment: "production", consumer_id: "acme-mobile", consumer_name: "", trace_id: TRACE_ID }] });
  await signIn(page);
  await open(page, START);
  await pick(row(page, /^respond,/));
  await expect.poll(() => param(page, "span")).toBe(SPAN.respond);
  const copied = () => page.evaluate(() => navigator.clipboard.readText());
  await page.getByRole("button", { name: "Copy link to this trace" }).click();
  await expect(page.getByRole("button", { name: "Copy link to this trace: copied" })).toBeVisible();
  const link = await copied();
  await page.getByRole("button", { name: "Copy the trace ID" }).click();
  await expect.poll(copied).toBe(TRACE_ID);

  await page.goto(link);
  await expect(page.locator('[role="treeitem"][aria-selected="true"]')).toContainText("respond");
  await explore(page).click();
  await page.waitForURL((url) => url.pathname === "/project/shop/explore");
  expect(param(page, "id")).toBe("cmVxLTE");
  await expect(page.getByRole("dialog").filter({ hasText: "/v1/charges" })).toBeVisible();
});

test("15. the keyboard moves, opens, closes and selects, with one tab stop", async ({ page }) => {
  await signIn(page);
  await open(page);
  await expect(names(page)).toHaveText(TREE);
  await button(page, "Copy the trace ID").focus();
  await page.keyboard.press("Tab");
  const now = page.locator('[role="treeitem"]:focus');
  await expect(now).toContainText("POST /v1/charges");
  await expect(page.locator('[role="treeitem"][tabindex="0"]')).toHaveCount(1);
  const press = async (key: string, name: string) => {
    await page.keyboard.press(key);
    await expect(now, key).toContainText(name);
  };
  await press("ArrowDown", "auth.verify_token");
  await press("ArrowDown", "customer.load_methods");
  await press("ArrowRight", "customer.load_methods");
  await expect(now).toHaveAttribute("aria-expanded", "true");
  await press("ArrowRight", "SELECT payment_methods");
  await press("ArrowLeft", "customer.load_methods");
  await press("ArrowLeft", "customer.load_methods");
  await expect(now).toHaveAttribute("aria-expanded", "false");
  await press("End", "respond");
  await press("Home", "POST /v1/charges");
  await press("PageDown", "respond");
  await press("PageUp", "POST /v1/charges");
  await press("ArrowDown", "auth.verify_token");
  await page.keyboard.press("Enter");
  await expect(now).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => param(page, "span")).toBe(SPAN.auth);
  // With the details open, the arrows show each span moved to; the same row again closes them.
  await press("ArrowDown", "customer.load_methods");
  await expect.poll(() => param(page, "span")).toBe(SPAN.load);
  const panel = page.getByRole("region", { name: "Span customer.load_methods" });
  await expect(panel).toBeVisible();
  await page.keyboard.press("Space");
  await expect(panel).toHaveCount(0);
  await expect(now).toContainText("customer.load_methods");
});

test("16. HTML in names, services and messages is text", async ({ page }) => {
  const html = '<img src=x onerror="window.hacked=1">';
  await signIn(page);
  await one({
    spans: [{ span_id: sid(1), name: html, service_name: html, start: TRACE_START, duration_ms: 20 }, { span_id: sid(2), parent_span_id: sid(1), name: "child", start: after(5), duration_ms: 5 }, { span_id: sid(3), parent_span_id: sid(1), name: "other", start: after(9), duration_ms: 5 }],
    logs: [{ id: "YQ", span_id: sid(1), timestamp: after(1), message: html }],
    findings: [{ detector: "slow_query", issue_id: "", span_id: sid(2), parent_span_id: sid(1), calls: 2, total_ms: 5, subject: html }],
  });
  await open(page);
  await expect(title(page)).toHaveText(html);
  await expect(names(page)).toHaveText([html, `INFO ${html}`, "child", "other"]);
  await expect(found(page)).toContainText(`${html} ran 2 times under ${html}`);
  expect(await page.locator(".trp img").count()).toBe(0);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test("17. no serious accessibility problem in the trace and its states, light and dark", async ({ page }) => {
  test.setTimeout(120_000);
  const check = async (what: string, ready: Locator) => {
    await expect(ready).toBeVisible();
    // The details fade in, and half-faded text has too little contrast.
    await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)));
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`), what).toEqual([]);
  };
  await signIn(page);
  await expect(title(page)).toBeVisible();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await seed({ traces: [CHARGE] });
    await open(page, `span=${SPAN.stripe}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await check(`${theme} trace`, row(page, /^POST api.stripe.com/));
    await seed({ traces: [CHARGE], delay_ms: { summary: 9000, spans: 9000 } });
    await open(page);
    await check(`${theme} loading`, bones(page));
    await seed({ traces: [CHARGE], fail: ["summary", "spans"] });
    await open(page);
    await check(`${theme} failed`, page.getByText("Couldn’t load this trace"));
    await one({ ...CHARGE, spans: CHARGE.spans.slice(1) });
    await open(page);
    await check(`${theme} first span missing`, row(page, "Start of trace not stored"));
    await seed({});
    await open(page);
    await check(`${theme} not stored`, page.getByText("This trace isn’t stored"));
    await one({ requests: CHARGE.requests });
    await open(page);
    await check(`${theme} only the request`, page.getByText("Only the request was kept"));
    await seed({ traces: [CHARGE], fail: ["spans"] });
    await open(page);
    await check(`${theme} no spans`, page.getByText("Couldn’t load the spans"));
  }
});

test("18. a session that ends while the page is open leads to sign-in", async ({ page }) => {
  await seed({ traces: [CHARGE], fail: ["spans"] });
  await signIn(page);
  await open(page);
  await expect(box(page)).toContainText("Couldn’t load the spans");
  await seed({ traces: [CHARGE] });
  await page.context().clearCookies();
  await button(page, "Try again").click();
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("reason") === "session_expired");
});

test("19. the route handlers refuse another project and bad input", async ({ page }) => {
  await signIn(page);
  const get = async (path: string) => {
    const res = await page.request.get(`/api/projects/${path}`);
    return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
  };
  for (const part of ["summary", "spans"]) {
    expect((await get(`shop/traces/${TRACE_ID}/${part}`)).body.ok, part).toBe(true);
    expect(await get(`other-shop/traces/${TRACE_ID}/${part}`), part).toEqual({ status: 404, body: { ok: false, code: "not_found" } });
    expect(await get(`shop/traces/${TRACE_ID.slice(1)}/${part}`), part).toEqual({ status: 404, body: { ok: false, code: "not_found" } });
    expect((await get(`shop/traces/${TRACE_ID}/${part}?start=yesterday`)).status, part).toBe(422);
  }
});
