// The panel of the trace page against the fake identity (e2e-fake/fake-identity.ts): logs in full,
// logs that stand under no span, span links and the way to an exception. Its traces are in
// e2e-fake/fake-trace.ts; the page around the panel is in trace-page.spec.ts. No email is sent here.
import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";
import { type FakeOneTrace, type FakeTraceSpan, type OneTraceSeed, STACK, TRACE_ID, TRACE_START, after, sid } from "./fake-trace.ts";

const IDENTITY = "http://localhost:18080";
const PAGE = `/project/shop/traces/${TRACE_ID}`;
const OTHER = "0af7651916cd43dd8448eb211c80319c";
const LONG = `charge declined ${"and tried again ".repeat(30)}until it gave up`;
const LINES = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n");
const S = { root: sid(1), query: sid(2), stripe: sid(3), publish: sid(4), poll: sid(10), pollLast: sid(12) };
const LOG = { raised: "cmFpc2Vk", full: "ZnVsbA", bare: "YmFyZQ", own: "b3du", outside: "b3V0c2lkZQ", orphan: "b3JwaGFu", twice: "dHdpY2U" };

const span = (span_id: string, name: string, at: number, duration_ms: number, more: Partial<FakeTraceSpan> = {}): FakeTraceSpan => ({ span_id, parent_span_id: S.root, name, start: after(at), duration_ms, service_name: "payments-api", ...more });
/** A failed charge as an API Lens SDK sends it: the exception is on the request, not on the query that raised it. */
const TRACE: FakeOneTrace = {
  trace_id: TRACE_ID,
  spans: [
    span(S.root, "POST /v1/charges", 0, 900, { parent_span_id: "", kind: "server", status: "error", status_code: 500 }),
    span(S.query, "SELECT id FROM cards", 10, 40, { kind: "db", dep_kind: "db", status: "error", attributes: { "db.system": "postgresql" } }),
    span(S.stripe, "POST api.stripe.com", 60, 200, { kind: "client", dep_kind: "http", status: "error", events: [{ time: after(250), name: "exception", attributes: { "exception.type": "CardError", "exception.message": "declined" } }] }),
    ...[0, 1, 2].map((n) => span(sid(10 + n), "poll queue", 300 + n * 20, 10)),
    span(S.publish, "publish charges", 400, 5, {
      kind: "producer", dep_kind: "queue",
      links: [{ trace_id: TRACE_ID, span_id: S.pollLast }, { trace_id: TRACE_ID, span_id: sid(99) }, { trace_id: OTHER, span_id: sid(7) }, { trace_id: OTHER, span_id: sid(7) }],
    }),
  ],
  logs: [
    { id: LOG.outside, timestamp: after(1), message: "worker started", attributes: { worker: "w-1" } },
    { id: LOG.own, span_id: S.query, timestamp: after(45), message: "lock timeout", logger_name: "db" },
    { id: LOG.full, span_id: S.publish, timestamp: after(401), message: LONG, logger_name: "charges", attributes: { charge: "ch_3Qx", note: "" }, payload: LINES, code: { file: "/app/api/charges.py", line: 71, function: "create" } },
    { id: LOG.bare, span_id: S.publish, timestamp: after(402), message: "published" },
    { id: LOG.orphan, span_id: sid(98), timestamp: after(500), message: "written elsewhere" },
    { id: LOG.twice, timestamp: after(510), message: "said twice" },
    { id: LOG.twice, timestamp: after(510), message: "said twice" },
    { id: LOG.raised, span_id: S.root, timestamp: after(890), level: "ERROR", message: "CardDeclinedError: card_declined", exception: true, attributes: { "exception.type": "CardDeclinedError", "exception.message": "card_declined" }, payload: STACK },
  ],
};

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
  return res;
};
const seed = (more: Partial<OneTraceSeed> = {}) => post("/__fake/trace", { traces: [TRACE], ...more });
const without = (id: string): OneTraceSeed => ({ traces: [{ ...TRACE, logs: TRACE.logs?.filter((l) => l.id !== id) }] });
/** How often a log was read since the last seed. */
async function logReads(id?: string): Promise<number> {
  const all = (await (await fetch(`${IDENTITY}/__fake/trace`)).json()) as { reads: { read: string; path: string }[] };
  return all.reads.filter((r) => r.read === "log" && (!id || r.path.endsWith(`/${id}`))).length;
}

async function signIn(page: Page) {
  const { code } = (await (await post("/__fake/handoff", { next: "/project/shop/dependencies" })).json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`, { waitUntil: "commit" });
  await page.waitForURL((url) => url.pathname === "/project/shop/dependencies", { waitUntil: "commit" });
}
const inDrawer = (span = "") => `/project/shop/traces?env=all&trace=${TRACE_ID}${span ? `&span=${span}` : ""}`;
async function open(page: Page, span = "", url = `${PAGE}${span ? `?span=${span}` : ""}`) {
  await page.goto(url);
  await expect(row(page, /^POST \/v1\/charges,/)).toBeVisible();
}

const row = (page: Page, name: RegExp) => page.getByRole("treeitem", { name });
const marked = (page: Page) => page.locator('[role="treeitem"][aria-selected="true"]');
const spanPanel = (page: Page) => page.getByRole("region", { name: /^Span / });
const logPanel = (page: Page) => page.getByRole("region", { name: "Log details" });
const entry = (page: Page, text: string) => page.locator(".trs-loglist > li").filter({ hasText: text });
const button = (at: Page | Locator, name: string) => at.getByRole("button", { name, exact: true });
const details = (log: Locator) => log.locator(".trs-row").evaluateAll((all) => all.map((d) => [...d.children].map((c) => c.textContent).join(": ")));
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
/** Picks a row by its name: an open panel covers the rest of it. */
const pick = (at: Locator) => at.click({ position: { x: 200, y: 15 } });
const outside = (page: Page) => row(page, /^Log, INFO worker started/);

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async () => {
  await seed();
});
// Every spec shares one fake server: put back what this one changed.
test.afterEach(async () => {
  await post("/__fake/trace", {});
});

/** Scenario 1, on the page and in the drawer. */
async function logInFull(page: Page) {
  const log = entry(page, "charge declined");
  expect(await log.locator(".trs-log__msg").textContent()).toHaveLength(300);
  await expect(button(log, "Show details")).toHaveAttribute("aria-expanded", "false");
  expect(await logReads()).toBe(0);
  await button(log, "Show details").click();
  await expect(log.locator(".trs-log__msg")).toHaveText(LONG);
  expect(await details(log)).toEqual(["Time: Dec 27, 2026, 14:58:13.401 UTC", "Logger: charges", "Code: /app/api/charges.py:71 in create", "charge: ch_3Qx", "note: empty"]);
  await expect(log.getByRole("region", { name: "Payload" })).toContainText("line 80");
  await button(log, "Hide details").click();
  await expect(log.locator(".trs-row")).toHaveCount(0);
  await button(log, "Show details").click();
  await expect(log.locator(".trs-row")).toHaveCount(5);
  expect(await logReads()).toBe(1);
}

test("1. an ordinary log opens in full, and is read once", async ({ page }) => {
  await signIn(page);
  await open(page, S.publish);
  await logInFull(page);
});

test("2. a log picked in the tree is open and marked in its span's panel", async ({ page }) => {
  await signIn(page);
  await open(page);
  await pick(row(page, /^Log, INFO published/));
  await expect(page.getByRole("region", { name: "Span publish charges" })).toBeVisible();
  await expect(entry(page, "published")).toHaveClass(/is-focused/);
  await expect(button(entry(page, "published"), "Hide details")).toBeVisible();
  await expect(button(entry(page, "charge declined"), "Show details")).toBeVisible();
  await expect.poll(() => [param(page, "span")]).toEqual([S.publish]);
  // Read, not only asked for.
  await expect(entry(page, "published")).toContainText("No other details for this log.");
  expect([await logReads(LOG.bare), await logReads(LOG.full)]).toEqual([1, 0]);
  // Hidden, and picked again: it opens again, from what was read.
  await button(entry(page, "published"), "Hide details").click();
  await expect(button(entry(page, "published"), "Show details")).toBeVisible();
  await pick(row(page, /^Log, INFO published/));
  await expect(button(entry(page, "published"), "Hide details")).toBeVisible();
  expect(await logReads(LOG.bare)).toBe(1);
});

test("3. a log that fails, is gone or has nothing more says so, and the rest stays", async ({ page }) => {
  await signIn(page);
  await open(page, S.publish);
  const log = entry(page, "charge declined");
  await seed({ fail: ["log"] });
  await button(log, "Show details").click();
  await expect(log.getByRole("alert")).toContainText("Couldn’t load this log.");
  await expect(log.locator(".trs-log__msg")).toContainText("charge declined");
  await expect(page.getByRole("heading", { name: "Links" })).toBeVisible();
  await seed();
  await button(log, "Try again").click();
  await expect(log).toBeFocused();
  await expect(log.locator(".trs-row")).toHaveCount(5);
  await expect(log.getByRole("alert")).toHaveCount(0);

  const bare = entry(page, "published");
  await button(bare, "Show details").click();
  await expect(bare).toContainText("No other details for this log.");
  expect(await details(bare)).toEqual(["Time: Dec 27, 2026, 14:58:13.402 UTC"]);

  await open(page, S.publish);
  await post("/__fake/trace", without(LOG.full));
  await button(log, "Show details").click();
  await expect(log).toContainText("This log is no longer stored.");
  await expect(button(log, "Try again")).toHaveCount(0);

  // An error log is read at once.
  const error = page.locator(".trs-errcard");
  await seed({ fail: ["log"] });
  await open(page, S.root);
  await expect(error.getByRole("alert")).toContainText("Couldn’t load the stack trace.");
  await expect(error).toContainText("card_declined");
  await seed();
  await button(error, "Try again").click();
  await expect(error).toContainText("stripe_client.py:142");
  await expect(error.getByRole("alert")).toHaveCount(0);
  await open(page, S.query);
  await post("/__fake/trace", without(LOG.raised));
  await pick(row(page, /^POST \/v1\/charges,/));
  await expect(error).toContainText("The stack trace is no longer stored.");
  await expect(button(error, "Try again")).toHaveCount(0);
});

/** Scenario 4 without its history, on the page and in the drawer. */
async function looseLogs(page: Page) {
  await pick(outside(page));
  await expect(logPanel(page)).toContainText("This log wasn’t written in a span.");
  await expect.poll(() => details(logPanel(page))).toEqual(["Time: Dec 27, 2026, 14:58:13.001 UTC", "worker: w-1"]);
  await expect(spanPanel(page)).toHaveCount(0);
  await expect(marked(page)).toHaveCount(1);
  await expect(marked(page)).toContainText("worker started");
  await expect.poll(() => param(page, "span")).toBeNull();
  await button(logPanel(page), "Close log details").click();
  await expect(logPanel(page)).toHaveCount(0);
  await expect(outside(page)).toBeFocused();
  await expect(marked(page)).toHaveCount(0);

  await pick(row(page, /written elsewhere/));
  await expect(logPanel(page)).toContainText("The span this log was written in isn’t among the spans shown.");
  await expect(marked(page)).toHaveCount(1);
  await expect(marked(page)).toContainText("written elsewhere");
  await pick(row(page, /written elsewhere/));
  await expect(logPanel(page)).toHaveCount(0);

  // One id listed twice is two rows.
  const twice = row(page, /said twice/);
  await pick(twice.nth(0));
  await expect(marked(page)).toHaveCount(1);
  await pick(twice.nth(1));
  await expect(logPanel(page)).toBeVisible();
  await expect(twice.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(twice.nth(0)).toHaveAttribute("aria-selected", "false");
  await pick(twice.nth(1));
  await expect(logPanel(page)).toHaveCount(0);
}

test("3b. an error log shows what its exception view leaves out", async ({ page }) => {
  await post("/__fake/trace", {
    traces: [{
      ...TRACE,
      logs: [
        { id: "ZXJyMQ", span_id: S.publish, timestamp: after(401), level: "ERROR", message: "CardDeclinedError: card_declined", exception: true, logger_name: "apilens.exception", release: "v2.4.0", attributes: { "exception.type": "CardDeclinedError", "exception.message": "card_declined", "exception.chain_depth": "2", "log.message": "could not charge card 42", "log.logger": "charges", charge: "ch_1" }, payload: STACK },
        { id: "ZXJyMg", span_id: S.publish, timestamp: after(402), level: "ERROR", message: "settle failed", logger_name: "settle", payload: '{"batch":7}', code: { file: "/app/settle.py", line: 9, function: "run" } },
      ],
    }],
  });
  await signIn(page);
  await open(page, S.publish);
  const [raised, plain] = [page.locator(".trs-errcard").nth(0), page.locator(".trs-errcard").nth(1)];
  await expect(raised).toContainText("could not charge card 42");
  await expect(raised).toContainText("stripe_client.py:142");
  await expect(raised.locator(".trs-row")).toHaveCount(0);
  await button(raised, "Show details").click();
  expect(await details(raised)).toEqual(["Time: Dec 27, 2026, 14:58:13.401 UTC", "Logger: apilens.exception", "Release: v2.4.0", "charge: ch_1", "exception.chain_depth: 2", "log.logger: charges"]);
  await expect(plain).toContainText("settle failed");
  await expect(plain).toContainText('{"batch":7}');
  await button(plain, "Show details").click();
  expect(await details(plain)).toEqual(["Time: Dec 27, 2026, 14:58:13.402 UTC", "Logger: settle", "Code: /app/settle.py:9 in run"]);
});

test("3c. a span with hundreds of errors reads its details first, and an error when it is about to be seen", async ({ page }) => {
  await post("/__fake/trace", {
    traces: [{ ...TRACE, logs: Array.from({ length: 300 }, (_, i) => ({ id: `ZXJy${i}`, span_id: S.publish, timestamp: after(401 + i), level: "ERROR", message: `failure ${i}.` })) }],
  });
  await signIn(page);
  await open(page, S.publish);
  await expect(page.getByRole("heading", { name: "Links" })).toBeAttached();
  const all = (await (await fetch(`${IDENTITY}/__fake/trace`)).json()) as { reads: { read: string }[] };
  const order = all.reads.map((r) => r.read).filter((r) => r === "span" || r === "log");
  expect(order[0]).toBe("span");
  expect(order.filter((r) => r === "log").length).toBeLessThan(40);
  const list = page.locator(".trs-loglist > li");
  await expect(list).toHaveCount(50);
  await button(page, "Show all 300 logs").click();
  await expect(list).toHaveCount(300);
  await expect(list.nth(50)).toBeFocused();
  expect(await logReads()).toBeLessThan(80);

  // One past the first 50, picked in the tree, is in the list.
  await open(page, S.publish);
  await expect(list).toHaveCount(50);
  await row(page, /^Log, ERROR failure 0\./).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.locator(".trs-errcard.is-focused")).toContainText("failure 299.");
  await expect(page.locator(".trs-errcard.is-focused")).toBeInViewport();
});

test("4. a log that stands under no span opens in the panel's place, and the link lets go of the span", async ({ page }) => {
  await signIn(page);
  await open(page, S.query);
  await expect(spanPanel(page)).toBeVisible();
  await looseLogs(page);

  await pick(row(page, /^SELECT id FROM cards,/));
  await expect.poll(() => param(page, "span")).toBe(S.query);
  await pick(outside(page));
  await expect(logPanel(page)).toBeVisible();
  await expect.poll(() => param(page, "span")).toBeNull();
  await page.goBack();
  await expect(page.getByRole("region", { name: "Span SELECT id FROM cards" })).toBeVisible();
  await expect(logPanel(page)).toHaveCount(0);
  await expect(marked(page)).toContainText("SELECT cards");

  // A link to a span that is not shown loses its notice with the span.
  await open(page, sid(77));
  await expect(page.getByText("The linked span isn’t among the spans shown.")).toBeVisible();
  await pick(outside(page));
  await expect(page.getByText("The linked span isn’t among the spans shown.")).toHaveCount(0);
  await expect(logPanel(page)).toBeVisible();
});

test("4b. the row of what the panel shows stays in view in a long trace", async ({ page }) => {
  const tail = sid(300);
  await post("/__fake/trace", {
    traces: [{
      trace_id: TRACE_ID,
      spans: [
        span(S.root, "POST /v1/charges", 0, 900, { parent_span_id: "" }),
        ...Array.from({ length: 60 }, (_, i) => span(sid(100 + i), "tick", 10 + i, 1)),
        span(tail, "tail", 500, 5, { links: [{ trace_id: TRACE_ID, span_id: tail }] }),
      ],
      logs: [...Array.from({ length: 40 }, (_, i) => ({ id: `bG9nLT${i}`, timestamp: after(600 + i), message: `loose ${i}` }))],
    }],
  });
  await signIn(page);
  // The group of 60 is open only for the linked span, and folds when the link lets go of it.
  // The first row is not drawn there, so these do not wait for it.
  await page.goto(`${PAGE}?span=${sid(159)}`);
  await expect(marked(page)).toBeInViewport();
  await pick(row(page, /loose 3,/));
  await expect(logPanel(page)).toBeVisible();
  await expect(row(page, /tick, payments-api, starts/)).toHaveCount(0);
  await expect(marked(page)).toContainText("loose 3");
  await expect(marked(page)).toBeInViewport();

  // A link to the open span itself brings its row back.
  await page.goto(`${PAGE}?span=${tail}`);
  await pick(row(page, /^60 × tick/));
  await page.locator(".trw").evaluate((e) => e.scrollTo(0, 0));
  await expect(marked(page)).not.toBeInViewport();
  await button(page.getByRole("region", { name: "Links" }), "tail").click();
  await expect(marked(page)).toBeFocused();
  await expect(marked(page)).toBeInViewport();
});

test("5. the keyboard opens such a log, walks from it and closes it, with one tab stop", async ({ page }) => {
  await signIn(page);
  await open(page);
  const now = page.locator('[role="treeitem"]:focus');
  await outside(page).focus();
  await expect(logPanel(page)).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(logPanel(page)).toContainText("This log wasn’t written in a span.");
  const entries = await page.evaluate(() => window.history.length);
  // Rows of no span and no loose log leave the panel as it is.
  await page.keyboard.press("ArrowUp");
  await expect(now).toContainText("CardDeclinedError");
  await expect(logPanel(page)).toContainText("worker started");
  for (const at of ["published", "charge declined", "publish charges"]) {
    await page.keyboard.press("ArrowUp");
    await expect(now).toContainText(at);
  }
  await expect(page.getByRole("region", { name: "Span publish charges" })).toBeVisible();
  await expect(logPanel(page)).toHaveCount(0);
  await expect.poll(() => param(page, "span")).toBe(S.publish);
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await expect(now).toContainText("worker started");
  await expect(logPanel(page)).toContainText("worker started");
  await expect.poll(() => param(page, "span")).toBeNull();
  await page.keyboard.press("ArrowDown");
  await expect(now).toContainText("written elsewhere");
  await expect(logPanel(page)).toContainText("The span this log was written in isn’t among the spans shown.");
  await page.keyboard.press("Home");
  await expect(page.getByRole("region", { name: "Span POST /v1/charges" })).toBeVisible();
  await expect.poll(() => param(page, "span")).toBe(S.root);
  await expect(marked(page)).toContainText("POST /v1/charges");
  await page.keyboard.press("End");
  await expect(now).toContainText("said twice");
  await expect(logPanel(page)).toBeVisible();
  await expect(marked(page)).toHaveCount(1);
  await expect.poll(() => param(page, "span")).toBeNull();
  expect(await page.evaluate(() => window.history.length)).toBe(entries);
  await expect(page.locator('[role="treeitem"][tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(logPanel(page)).toHaveCount(0);
  await expect(now).toContainText("said twice");
});

/** Scenario 6 up to the other trace, on the page and in the drawer. */
async function spanLinks(page: Page) {
  const links = page.getByRole("region", { name: "Links" }).getByRole("listitem");
  await expect(links).toHaveText(["poll queue", `Span ${sid(99)}, not among the spans shown`, `Span ${sid(7)} of trace 0af76519…80319c`]);
  await expect(links.nth(1).locator("a, button")).toHaveCount(0);
  await expect(links.nth(2).getByRole("link")).toHaveAttribute("href", `/project/shop/traces/${OTHER}?span=${sid(7)}`);
  // It is folded with its like in one row, which opens for it.
  await button(links.nth(0), "poll queue").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Span poll queue" })).toBeVisible();
  await expect.poll(() => param(page, "span")).toBe(S.pollLast);
  await expect(marked(page)).toBeFocused();
  await expect(marked(page)).toBeInViewport();
}

test("5b. keys pressed faster than the link follows leave the focus where they end", async ({ page }) => {
  await signIn(page);
  await open(page);
  const now = page.locator('[role="treeitem"]:focus');
  await outside(page).focus();
  await page.keyboard.press("Enter");
  // Each key is drawn before the next one; the link is not always.
  const press = (keys: string[], wait: number) =>
    page.evaluate(
      async ([all, ms]) => {
        for (const key of all) {
          document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
          await new Promise((done) => setTimeout(done, ms));
        }
      },
      [keys, wait] as const,
    );
  for (let round = 0; round < 12; round++) {
    await expect(logPanel(page)).toContainText("worker started");
    await expect.poll(() => param(page, "span")).toBeNull();
    // Up to the span, and at once back to its log, which shows nothing of its own.
    await press(["ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowDown"], round % 4);
    await expect.poll(() => param(page, "span")).toBe(S.publish);
    await page.waitForTimeout(100);
    await expect(now).toContainText("charge declined");
    await press(["ArrowDown", "ArrowDown", "ArrowDown"], 0);
    await expect(now).toContainText("worker started");
  }
});

test("5c. a span opened from the panel takes the focus, also after keys that came back to where they started", async ({ page }) => {
  await signIn(page);
  await open(page, S.query);
  const pointer = button(page, "Open that span");
  for (let round = 0; round < 6; round++) {
    await row(page, /^SELECT id FROM cards/).focus();
    await expect(pointer).toBeVisible();
    // Up and down before the link is drawn: it never names the row in between.
    await page.evaluate(async (ms) => {
      for (const key of ["ArrowUp", "ArrowDown"]) {
        document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await new Promise((done) => setTimeout(done, ms));
      }
    }, round % 3);
    await expect.poll(() => param(page, "span")).toBe(S.query);
    await pointer.click();
    await expect.poll(() => param(page, "span")).toBe(S.root);
    await expect(marked(page)).toContainText("POST /v1/charges");
    await expect(marked(page)).toBeFocused();
    await page.goBack();
    await expect.poll(() => param(page, "span")).toBe(S.query);
  }
});

test("6. a span's links lead to spans of this trace and to other traces", async ({ page }) => {
  await signIn(page);
  await open(page, S.publish);
  await spanLinks(page);
  await page.goBack();
  await expect(page.getByRole("region", { name: "Span publish charges" })).toBeVisible();
  await page.getByRole("region", { name: "Links" }).getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/project/shop/traces/${OTHER}` && url.searchParams.get("span") === sid(7));
  await open(page, S.query);
  await expect(page.getByRole("heading", { name: "Links" })).toHaveCount(0);

  // The linked span is a child of one of several repeats, which are folded in one row.
  const messages = [0, 1, 2].flatMap((n) => [span(sid(20 + n), "process message", 100 + n * 10, 8), span(sid(30 + n), `SELECT job ${n}`, 101 + n * 10, 2, { parent_span_id: sid(20 + n) })]);
  await post("/__fake/trace", { traces: [{ ...TRACE, logs: [], spans: [span(S.root, "POST /v1/charges", 0, 900, { parent_span_id: "", links: [{ trace_id: TRACE_ID, span_id: sid(31) }] }), ...messages] }] });
  await open(page, S.root);
  await expect(row(page, /^3 × process message/)).toBeVisible();
  await button(page.getByRole("region", { name: "Links" }), "SELECT job 1").click();
  await expect(marked(page)).toContainText("SELECT job 1");
  await expect(marked(page)).toBeFocused();
});

const POINTER = "An exception is stored on POST /v1/charges.";
/** Scenario 7 once the details are read, on the page and in the drawer. */
async function toTheException(page: Page) {
  await expect(spanPanel(page).getByText(POINTER)).toBeVisible();
  await button(spanPanel(page), "Open that span").click();
  await expect(page.locator(".trs-errcard")).toContainText("CardDeclinedError");
  await expect.poll(() => param(page, "span")).toBe(S.root);
  await expect(marked(page)).toContainText("POST /v1/charges");
  await expect(marked(page)).toBeFocused();
  await expect(page.getByText(POINTER)).toHaveCount(0);
}

test("7. a failed span points to the span above it that holds the exception", async ({ page }) => {
  await signIn(page);
  const own = async () => {
    const log = entry(page, "lock timeout");
    await button(log, "Show details").click();
    await expect(log).toContainText("Logger");
  };
  // The read of the span waits until the test lets it go.
  let letGo = () => {};
  const held = new Promise<void>((done) => {
    letGo = done;
  });
  await page.route(`**/spans/${S.query}*`, async (route) => {
    await held;
    await route.continue();
  });
  await open(page, S.query);
  await expect(page.getByLabel("Loading span details")).toBeVisible();
  await expect(spanPanel(page).getByText(POINTER)).toBeVisible();
  await own();
  await expect(page.getByLabel("Loading span details")).toBeVisible();
  letGo();
  await expect(page.getByLabel("Loading span details")).toHaveCount(0);
  await page.unroute(`**/spans/${S.query}*`);
  await seed({ fail: ["span"] });
  await open(page, S.query);
  await expect(spanPanel(page).getByRole("alert")).toContainText("Couldn’t load this span’s details.");
  await expect(spanPanel(page).getByText(POINTER)).toBeVisible();
  await own();
  await seed();
  await open(page, S.query);
  await toTheException(page);
  // Its own exception needs no pointer, and neither does a span that did not fail.
  for (const name of [/^POST api.stripe.com,/, /^publish charges,/]) {
    await pick(row(page, name));
    await expect(spanPanel(page)).toBeVisible();
    await expect(page.getByLabel("Loading span details")).toHaveCount(0);
    await expect(page.getByText("An exception is stored on")).toHaveCount(0);
  }
});

test("8. all of it works in the drawer over the traces list", async ({ page }) => {
  await signIn(page);
  const drawer = page.getByRole("dialog", { name: "Trace details" });
  await open(page, "", inDrawer(S.publish));
  await expect(drawer).toBeVisible();
  await logInFull(page);
  const payload = page.getByRole("region", { name: "Payload" });
  await payload.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => payload.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
  expect(param(page, "trace")).toBe(TRACE_ID);
  await looseLogs(page);
  await expect(drawer).toBeVisible();

  await open(page, "", inDrawer(S.publish));
  await spanLinks(page);
  await open(page, "", inDrawer(S.query));
  await toTheException(page);
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(spanPanel(page)).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);

  await open(page, "", inDrawer(S.publish));
  await page.getByRole("region", { name: "Links" }).getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/project/shop/traces/${OTHER}`);
});

test("9. HTML in logs and linked spans is text", async ({ page }) => {
  const html = '<img src=x onerror="window.hacked=1">';
  await post("/__fake/trace", {
    traces: [{
      trace_id: TRACE_ID,
      spans: [span(S.root, "POST /v1/charges", 0, 900, { parent_span_id: "", links: [{ trace_id: TRACE_ID, span_id: S.query }] }), span(S.query, html, 10, 40)],
      logs: [{ id: LOG.full, span_id: S.root, timestamp: after(20), message: html, logger_name: html, attributes: { [html]: html }, payload: html, code: { file: html, line: 1, function: html } }],
    }],
  });
  await signIn(page);
  await open(page, S.root);
  await button(page.locator(".trs-log"), "Show details").click();
  await expect(page.getByRole("region", { name: "Payload" })).toHaveText(html);
  await expect(page.locator(".trs-log__msg")).toHaveText(html);
  expect(await details(page.locator(".trs-log"))).toEqual(["Time: Dec 27, 2026, 14:58:13.020 UTC", `Logger: ${html}`, `Code: ${html}:1 in ${html}`, `${html}: ${html}`]);
  await expect(page.getByRole("region", { name: "Links" }).getByRole("button")).toHaveText(html);
  expect(await page.locator(".trp img").count()).toBe(0);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test("10. no serious accessibility problem in the panels, light and dark", async ({ page }) => {
  test.setTimeout(90_000);
  const check = async (what: string, ready: Locator) => {
    await expect(ready).toBeVisible();
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished)));
    const { violations } = await new AxeBuilder({ page }).include(".trw-panel").analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`), what).toEqual([]);
  };
  await signIn(page);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await seed();
    await open(page, S.publish);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await button(entry(page, "charge declined"), "Show details").click();
    await check(`${theme} links and an open log`, page.getByRole("region", { name: "Payload" }));
    await open(page, S.query);
    await check(`${theme} pointer`, page.getByText(POINTER));
    await pick(outside(page));
    await check(`${theme} log without a span`, logPanel(page).getByText("worker", { exact: true }));
    await seed({ fail: ["log"] });
    await open(page);
    await pick(outside(page));
    await check(`${theme} failed`, logPanel(page).getByRole("alert"));
  }
});

test("11. the log handler answers only for a log of its trace", async ({ page }) => {
  await seed({ traces: [TRACE, { trace_id: OTHER, spans: [span(S.root, "GET /", 0, 5)], logs: [{ id: "b3RoZXI", timestamp: TRACE_START, message: "secret of another trace" }] }] });
  await signIn(page);
  const get = async (path: string) => {
    const res = await page.request.get(`/api/projects/${path}`);
    return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
  };
  const refused = { status: 404, body: { ok: false, code: "not_found" } };
  expect(await get(`shop/traces/${TRACE_ID}/logs/${LOG.full}`)).toMatchObject({ status: 200, body: { ok: true } });
  expect(await get(`shop/traces/${OTHER}/logs/b3RoZXI`)).toMatchObject({ status: 200, body: { ok: true } });
  expect(await get(`shop/traces/${TRACE_ID}/logs/b3RoZXI`)).toEqual(refused);
  expect(await get(`shop/traces/${TRACE_ID}/logs/not%20an%20id`)).toEqual(refused);
  expect(await get(`other-shop/traces/${TRACE_ID}/logs/${LOG.full}`)).toEqual(refused);
});
