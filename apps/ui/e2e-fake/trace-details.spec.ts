// The span details and the search of the trace page against the fake identity (e2e-fake/fake-identity.ts),
// whose traces are in e2e-fake/fake-trace.ts. The page itself is in trace-page.spec.ts. No email is
// sent by any test here.
import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";
import { type FakeOneTrace, type FakeTraceSpan, type OneTraceRead, type OneTraceSeed, SPAN, STACK, TRACE_ID, TRACE_START, after, chargeTrace, sid } from "./fake-trace.ts";

const IDENTITY = "http://localhost:18080";
const PAGE = `/project/shop/traces/${TRACE_ID}`;
const CHARGE = chargeTrace();
const EXC_LOG = CHARGE.logs[0];
const INFO_LOG = CHARGE.logs[1];

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
  return res;
};
const seed = (s: OneTraceSeed) => post("/__fake/trace", s);
const one = (t: Partial<FakeOneTrace>, more: Omit<OneTraceSeed, "traces"> = {}) => seed({ traces: [{ trace_id: TRACE_ID, ...t }], ...more });
/** The last part of the path of one read since the last seed: a span id, a log id or `search`. */
async function reads(read: OneTraceRead): Promise<string[]> {
  const all = (await (await fetch(`${IDENTITY}/__fake/trace`)).json()) as { reads: { read: string; path: string }[] };
  return all.reads.filter((r) => r.read === read).map((r) => r.path.split("/").at(-1) ?? "");
}

async function signIn(page: Page) {
  const next = "/project/shop/dependencies";
  const { code } = (await (await post("/__fake/handoff", { next })).json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`, { waitUntil: "commit" });
  await page.waitForURL((url) => url.pathname === next, { waitUntil: "commit" });
}
/** Opens the trace, maybe at a span, and waits for its rows. */
async function open(page: Page, span = "") {
  await page.goto(`${PAGE}${span ? `?span=${span}` : ""}`, { waitUntil: "commit" });
  await expect(page.getByRole("treeitem").first()).toBeVisible();
}

const row = (page: Page, name: string | RegExp) => page.getByRole("treeitem", { name });
const drawer = (page: Page) => page.getByRole("region", { name: "Span details", exact: true });
const name = (page: Page) => drawer(page).getByRole("heading", { level: 2 });
const section = (page: Page, title: string) => drawer(page).getByRole("region", { name: title, exact: true });
const facts = (page: Page) => drawer(page).locator(".trd-facts > div").evaluateAll((all) => Object.fromEntries(all.map((d) => [d.querySelector("dt")?.textContent, d.querySelector("dd")?.textContent])));
const pairs = (at: Locator) => at.locator(".rd-kv__row").evaluateAll((all) => all.map((r) => [r.querySelector("dt")?.textContent, r.querySelector(".rd-kv__v")?.textContent]));
const button = (page: Page | Locator, label: string | RegExp) => page.getByRole("button", { name: label, exact: typeof label === "string" });
const field = (page: Page) => page.getByRole("searchbox", { name: "Search this trace by name or attribute" });
const count = (page: Page) => page.locator(".trs-count");
const marked = (page: Page) => page.locator(".trw-row.is-match .trw-text");
const current = (page: Page) => page.locator(".trw-row.is-current .trw-text");
const spanParam = (page: Page) => new URL(page.url()).searchParams.get("span");

// The size of the design's frames: the details stand beside the waterfall, not over it.
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(() => seed({ traces: [CHARGE] }));
// Every spec shares one fake server: put back what this one changed.
test.afterEach(() => seed({}));

test("1. a span's known facts show at once, then its details, also from a link", async ({ page }) => {
  await signIn(page);
  await seed({ traces: [CHARGE], delay_ms: { span: 1500 } });
  await open(page);
  await row(page, /^POST api.stripe.com/).click();
  await expect(name(page)).toHaveText("POST api.stripe.com/v1/charges");
  expect(await facts(page)).toEqual({ Duration: "240 ms", "Starts at": "+1.25 s", Status: "Failed", Kind: "client", Service: "payments-api" });
  await expect(drawer(page).getByRole("group", { name: "Loading span details" })).toBeVisible();
  await expect(button(page, "Collapse all")).toHaveCount(0);
  await expect(button(page, "Expand all")).toBeVisible();

  await expect(section(page, "Exception")).toContainText("CardDeclinedError: card_declined");
  expect(await pairs(section(page, "Attributes"))).toEqual([["error.type", "CardDeclinedError"], ["http.request.method", "POST"], ["http.response.status_code", "402"], ["server.address", "api.stripe.com"], ["url.path", "/v1/charges"]]);
  await expect(section(page, "Logs").getByRole("button")).toHaveText(["+1.49 sERRORCardDeclinedError: card_declined"]);
  await expect(drawer(page).getByRole("region")).toHaveCount(3);
  await expect(page.locator(".trw-head__line span")).toHaveText(["0", "1 s", "2 s"]);

  await seed({ traces: [CHARGE] });
  await open(page, SPAN.auth);
  await expect(name(page)).toHaveText("auth.verify_token");
  await expect(drawer(page)).toContainText("Nothing more is stored for this span.");
});

test("2. failed details leave the waterfall, and a late answer never replaces a newer span", async ({ page }) => {
  await signIn(page);
  await seed({ traces: [CHARGE], fail: ["span"] });
  await open(page);
  await row(page, /^POST api.stripe.com/).click();
  await expect(drawer(page).getByRole("alert")).toContainText("Couldn’t load this span’s details");
  await expect(drawer(page).getByRole("alert")).toContainText("The rest of the trace is still shown.");
  await expect(page.getByRole("treeitem")).toHaveCount(16);
  await seed({ traces: [CHARGE], delay_ms: { span: 1500 } });
  await button(drawer(page), "Try again").click();
  await expect.poll(() => reads("span")).toEqual([SPAN.stripe]);
  await seed({ traces: [CHARGE] });
  await row(page, /^charges.create,/).click();
  await expect(name(page)).toHaveText("charges.create");
  await expect(drawer(page)).toContainText("Nothing more is stored for this span.");
  await page.waitForTimeout(1800);
  await expect(name(page)).toHaveText("charges.create");
  await expect(drawer(page)).toContainText("Nothing more is stored for this span.");
  await row(page, /^POST api.stripe.com/).click();
  await expect(section(page, "Attributes")).toContainText("api.stripe.com");
  expect(await reads("span")).toEqual([SPAN.create]);
});

test("3. the details close with the button and Escape, and Back opens them again", async ({ page }) => {
  await signIn(page);
  await open(page);
  const focused = page.locator('[role="treeitem"]:focus');
  await row(page, /^auth.verify_token,/).click();
  await expect(drawer(page)).toBeVisible();
  await expect(page.locator(".trp-split > [role=status]")).toHaveText("Details of auth.verify_token are open.");
  await button(page, "Close span details").click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(focused).toContainText("auth.verify_token");
  await expect.poll(() => spanParam(page)).toBeNull();
  await page.goBack();
  await expect(name(page)).toHaveText("auth.verify_token");

  // The focus stays on the tree, so the arrow keys and Escape keep working there.
  await row(page, /^respond,/).click();
  await expect(focused).toContainText("respond");
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(focused).toContainText("respond");
  await page.goBack();
  await expect(name(page)).toHaveText("respond");
  await button(page, "Close span details").focus();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(focused).toContainText("respond");

  // A search moves on in the tree, and closing still returns to the closed span.
  await row(page, /^auth.verify_token,/).click();
  await field(page).fill("ledger");
  await expect(count(page)).toHaveText("1 of 2");
  await expect(field(page)).toBeFocused();
  await button(page, "Close span details").click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(focused).toContainText("auth.verify_token");

  // Failed only hides the closed span: its nearest parent takes the focus.
  await button(page, "Clear search").click();
  await row(page, /^auth.verify_token,/).click();
  await button(page, "Failed only").click();
  await button(page, "Close span details").click();
  await expect(row(page, /^auth.verify_token,/)).toHaveCount(0);
  await expect(focused).toContainText("POST /v1/charges");
});

test("4. exceptions show once each, with the app's own frames", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page);
  const card = drawer(page).getByRole("article");
  const frames = ["/app/stripe_client.py:142 in charge_card", "/app/api/charges.py:58 in create"];
  // OpenTelemetry data: a log and an event.
  await open(page, SPAN.stripe);
  await expect(card).toHaveCount(1);
  await expect(card.locator(".trd-frames li")).toHaveText(frames);
  await expect(card).not.toContainText("Recorded on this request or job.");
  await button(card, "Show stack trace").click();
  await expect(card.locator("pre")).toHaveText(STACK);
  await button(card, "Copy the stack trace").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(STACK);

  // An SDK: a log on the request's span only.
  const bare = CHARGE.spans.map((s) => ({ ...s, events: [] }));
  await one({ ...CHARGE, spans: bare, logs: [{ ...EXC_LOG, span_id: SPAN.root }] });
  await open(page, SPAN.root);
  await expect(card.locator(".trd-frames li")).toHaveText(frames);
  await expect(card).toContainText("Recorded on this request or job. It may have started in one of the failed spans below it.");

  // An event only.
  await one({ ...CHARGE, logs: [] });
  await open(page, SPAN.stripe);
  await expect(card.locator(".trd-exc__title")).toHaveText("CardDeclinedError: card_declined");
  await expect(card.locator(".trd-frames li")).toHaveText(frames);
  expect(await reads("log")).toEqual([]);

  const second = { ...EXC_LOG, id: "c2Vjb25k", timestamp: after(2486), message: "TimeoutError: too slow", attributes: { "exception.type": "TimeoutError", "exception.message": "too slow" }, payload: STACK.replace("CardDeclinedError: card_declined", "TimeoutError: too slow") };
  await one({ ...CHARGE, logs: [EXC_LOG, second] });
  await open(page, SPAN.stripe);
  await expect(card).toHaveCount(1);
  await expect(card.locator(".trd-frames li")).toHaveText(frames);
  expect(await reads("log")).toEqual([EXC_LOG.id]);
  await button(section(page, "Exceptions"), "TimeoutError: too slow").click();
  await expect(card).toHaveCount(2);
  await expect(card.nth(1).locator(".trd-frames li")).toHaveText(frames);
  expect(await reads("log")).toEqual([EXC_LOG.id, second.id]);

  // Opened with the keyboard, the card keeps the focus, so Escape still closes the details.
  await page.reload();
  await button(section(page, "Exceptions"), "TimeoutError: too slow").press("Enter");
  await expect(card.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await row(page, /^POST api.stripe.com/).click();
  await section(page, "Attributes").getByText("api.stripe.com").click();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
});

test("5. a failed child points to the request's exception, and shows none itself", async ({ page }) => {
  await signIn(page);
  await one({ ...CHARGE, spans: CHARGE.spans.map((s) => ({ ...s, events: [] })), logs: [{ ...EXC_LOG, span_id: SPAN.root }] });
  await open(page, SPAN.stripe);
  await expect(section(page, "Exception")).toContainText("An exception is stored on POST /v1/charges.");
  await expect(drawer(page).getByRole("article")).toHaveCount(0);
  await button(drawer(page), "Open that span").click();
  await expect(name(page)).toHaveText("POST /v1/charges");
  await expect(drawer(page).getByRole("article")).toHaveCount(1);
  await expect.poll(() => spanParam(page)).toBe(SPAN.root);
  await expect(page.locator('[role="treeitem"]:focus')).toContainText("POST /v1/charges");
});

test("6. attributes, events, links and the status message show, and lead on", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page);
  const other = "a".repeat(32);
  const holds: FakeTraceSpan = {
    ...CHARGE.spans.find((s) => s.span_id === SPAN.holds), span_id: SPAN.holds,
    status_message: "held for review", attributes: { "ledger.account": "acc_42", authorization: "[redacted]" },
    events: [{ time: after(600), name: "retry", attributes: { attempt: "2" } }],
    links: [{ trace_id: TRACE_ID, span_id: SPAN.auth }, { trace_id: other, span_id: sid(77) }],
  };
  await one({ ...CHARGE, spans: CHARGE.spans.map((s) => (s.span_id === SPAN.holds ? holds : s)), requests: [...CHARGE.requests, { ...CHARGE.requests[0], id: "cmVxLTI", span_id: SPAN.holds, path: "/v1/holds", timestamp: after(547) }] });
  await open(page, SPAN.holds);
  await expect(section(page, "Status message")).toContainText("held for review");
  expect(await pairs(section(page, "Attributes"))).toEqual([["authorization", "[redacted]"], ["ledger.account", "acc_42"]]);
  await expect(section(page, "Attributes").locator("mark")).toHaveText("[redacted]");
  await section(page, "Attributes").locator(".rd-kv__row").nth(1).hover();
  await button(drawer(page), "Copy ledger.account").click();
  await expect(button(drawer(page), "Copied ledger.account")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("acc_42");
  await expect(section(page, "Events")).toContainText("+600 ms retry");
  expect(await pairs(section(page, "Events"))).toEqual([["attempt", "2"]]);
  await expect(drawer(page).getByRole("link", { name: "Open request in Explore" })).toHaveAttribute("href", /\/project\/shop\/explore\?.*id=cmVxLTI/);
  await expect(section(page, "Links").getByRole("link")).toHaveAttribute("href", `/project/shop/traces/${other}?span=${sid(77)}`);
  await button(section(page, "Links"), "auth.verify_token").click();
  await expect(name(page)).toHaveText("auth.verify_token");
  await page.goBack();
  await section(page, "Links").getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/project/shop/traces/${other}`);
  await expect(page.getByText("This trace isn’t stored")).toBeVisible();
});

test("7. a log opens in full, from the details or the tree", async ({ page }) => {
  await signIn(page);
  await open(page, SPAN.insert);
  const full = drawer(page).locator(".trd-full");
  const line = (text: string) => section(page, "Logs").getByRole("button", { name: text });
  await line("charge ch_3Qx saved as declined").click();
  await expect(full).toContainText("/app/api/charges.py:71 in create");
  await expect(full.locator("pre")).toHaveText('{"charge":"ch_3Qx"}');
  await line("charge ch_3Qx saved as declined").click();
  await expect(full).toHaveCount(0);

  await row(page, /^Log, ERROR/).click();
  await expect(name(page)).toHaveText("POST api.stripe.com/v1/charges");
  await expect.poll(() => spanParam(page)).toBe(SPAN.stripe);
  await expect(full.locator("pre")).toHaveText(STACK);
  await line("CardDeclinedError: card_declined").click();
  await expect(full).toHaveCount(0);
  await row(page, /^Log, ERROR/).click();
  await expect(full.locator("pre")).toHaveText(STACK);
  // The focus stays on the log, so the arrow keys go on from there.
  await expect(page.locator('[role="treeitem"]:focus')).toContainText("ERROR");
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('[role="treeitem"]:focus')).toContainText("UPDATE holds SET status");

  const loose = { id: "bG9vc2U", timestamp: after(100), message: "pool warmed up", payload: "pool=8" };
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `bG9n${i}`, span_id: SPAN.auth, timestamp: after(10 + i), message: `check ${i}` }));
  await one({ ...CHARGE, logs: [loose, INFO_LOG, ...many] });
  await open(page);
  const scrollTo = (top: number) => page.locator(".trw").evaluate((el, y) => el.scrollTo(0, y), top);
  await scrollTo(1e6);
  await row(page, /pool warmed up/).click();
  await expect(name(page)).toHaveText("Log");
  await expect(full.locator("pre")).toHaveText("pool=8");
  expect(spanParam(page)).toBeNull();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);

  // With a span in the URL, leaving the log does not return to that span.
  await open(page, SPAN.auth);
  await scrollTo(1e6);
  await row(page, /pool warmed up/).click();
  await expect(name(page)).toHaveText("Log");
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(page.locator('[role="treeitem"]:focus')).toContainText("pool warmed up");
  await page.goBack();
  await expect(name(page)).toHaveText("auth.verify_token");
  await scrollTo(1e6);
  await row(page, /pool warmed up/).click();
  await row(page, /^respond,/).click();
  await expect(name(page)).toHaveText("respond");
  await expect(page.locator('[role="treeitem"]:focus')).toContainText("respond");
  await expect(row(page, /^respond,/)).toBeInViewport();
  await open(page);

  await scrollTo(0);
  await row(page, /^auth.verify_token,/).click();
  const lines = section(page, "Logs").locator(".trd-log");
  await expect(lines).toHaveCount(50);
  await button(drawer(page), "Show all 60 logs").click();
  await expect(lines).toHaveCount(60);
  await expect(lines.nth(50)).toBeFocused();

  await one({ ...CHARGE, logs: [INFO_LOG] }, { fail: ["log"] });
  await open(page, SPAN.insert);
  await line("charge ch_3Qx").click();
  await expect(full.getByRole("alert")).toContainText("Couldn’t load this log.");
  await one({ ...CHARGE, logs: [INFO_LOG] });
  await button(full, "Try again").click();
  await expect(full.locator("pre")).toBeVisible();
  await open(page, SPAN.insert);
  await expect(line("charge ch_3Qx")).toBeVisible();
  await one({ ...CHARGE, logs: [] });
  await line("charge ch_3Qx").click();
  await expect(full).toContainText("This log is no longer stored.");
});

test("8. a search marks its matches and steps through them", async ({ page }) => {
  await signIn(page);
  await seed({ traces: [CHARGE], delay_ms: { search: 800 } });
  await open(page, SPAN.auth);
  await field(page).fill("CARD");
  await expect(count(page)).toHaveText("Searching…");
  await expect(count(page)).toHaveText("1 of 1");
  await expect(marked(page)).toHaveText(["POST api.stripe.com/v1/charges"]);
  await expect(row(page, /^POST api.stripe.com.*, match/)).toHaveCount(1);

  // In a closed row, by name.
  await seed({ traces: [CHARGE] });
  await field(page).fill("payment_methods");
  await expect(count(page)).toHaveText("1 of 24");
  await expect(row(page, /^customer.load_methods,/)).toHaveAttribute("aria-expanded", "true");
  await expect(current(page)).toHaveCount(1);
  await expect(current(page)).toBeInViewport();
  const at = () => page.locator(".trw-row.is-current").getAttribute("aria-posinset");
  expect(await at()).toBe("1");
  await button(page, "Next match").click();
  await expect(count(page)).toHaveText("2 of 24");
  expect(await at()).toBe("2");
  await button(page, "Previous match").click();
  await button(page, "Previous match").click();
  await expect(count(page)).toHaveText("24 of 24");
  await expect(current(page)).toBeInViewport();
  await field(page).press("Enter");
  await expect(count(page)).toHaveText("1 of 24");
  await field(page).press("Shift+Enter");
  await expect(count(page)).toHaveText("24 of 24");
  expect(await reads("search")).toEqual(["search"]);
  // The details stayed on the span that was selected.
  await expect(name(page)).toHaveText("auth.verify_token");
  expect(spanParam(page)).toBe(SPAN.auth);

  // A key that moves nothing leaves nothing behind that takes the focus from the field.
  await open(page);
  await row(page, /^POST \/v1\/charges,/).focus();
  await page.keyboard.press("ArrowUp");
  await field(page).fill("ledger");
  await expect(count(page)).toHaveText("1 of 2");
  await expect(field(page)).toBeFocused();
  await button(page, "Clear search").click();
  // Nor does a span opened again, whose details are here, scroll the tree back later.
  await button(page, "Expand all").click();
  for (const which of [/^auth.verify_token,/, /^customer.load_methods,/, /^auth.verify_token,/]) await row(page, which).click();
  await expect(name(page)).toHaveText("auth.verify_token");
  const tree = page.locator(".trw");
  await tree.evaluate((el) => el.scrollTo(0, 1e6));
  await expect(row(page, /^respond,/)).toBeInViewport();
  await page.waitForTimeout(200);
  expect(await tree.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);

  await open(page);
  await button(page, "Failed only").click();
  await expect(page.getByRole("treeitem")).toHaveCount(4);
  await field(page).fill("ledger");
  await expect(count(page)).toHaveText("1 of 2");
  await expect(marked(page)).toHaveText(["ledger.reserve_funds", "POST ledger.internal/v1/holds"]);
});

test("9. a search without a match, too short, failed or past the list says so", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await field(page).fill("refund_id");
  await expect(count(page)).toHaveText("No spans match");
  await expect(button(page, "Next match")).toHaveCount(0);
  await seed({ traces: [CHARGE] });
  await field(page).fill("r");
  await expect(count(page)).toHaveText("");
  await page.waitForTimeout(500);
  expect(await reads("search")).toEqual([]);

  await seed({ traces: [CHARGE], fail: ["search"] });
  await field(page).fill("card");
  await expect(count(page)).toHaveText("Couldn’t search");
  await seed({ traces: [CHARGE] });
  await button(page, "Try again").click();
  await expect(count(page)).toHaveText("1 of 1");
  await button(page, "Clear search").click();
  await expect(field(page)).toHaveValue("");
  await expect(field(page)).toBeFocused();
  await expect(count(page)).toHaveText("");
  await expect(marked(page)).toHaveCount(0);
  await expect(current(page)).toHaveCount(0);

  const spans = Array.from({ length: 10_012 }, (_, i): FakeTraceSpan => ({ span_id: sid(i + 1), parent_span_id: i ? sid(1) : "", name: i === 0 ? "import" : i >= 10_000 ? "late" : i <= 3_412 ? "copy row" : "step", start: after(i), duration_ms: 5 }));
  await one({ spans });
  await open(page);
  await field(page).fill("copy");
  await expect(count(page)).toHaveText("1 of 1,000, 3,412 match");
  await field(page).fill("late");
  await expect(count(page)).toHaveText("12 match, past the spans shown");
  await expect(marked(page)).toHaveCount(0);
  await field(page).press("Escape");
  await expect(field(page)).toHaveValue("");
});

test("10. only the last text typed gives the result", async ({ page }) => {
  await signIn(page);
  await seed({ traces: [CHARGE], delay_ms: { search: 1500 } });
  await open(page);
  await field(page).fill("ledger");
  await expect.poll(() => reads("search")).toHaveLength(1);
  await seed({ traces: [CHARGE] });
  await field(page).fill("idempotency");
  await expect(marked(page)).toHaveText(["SET idempotency"]);
  await page.waitForTimeout(1800);
  await expect(marked(page)).toHaveText(["SET idempotency"]);
  await expect(count(page)).toHaveText("1 of 1");
});

test("11. a linked span past the list has its details, and one that is not stored says so", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const spans = Array.from({ length: 10_050 }, (_, i): FakeTraceSpan => ({ span_id: sid(i + 1), parent_span_id: i ? sid(1) : "", name: i ? `step ${i}` : "import", start: after(i), duration_ms: 5, attributes: { index: String(i) } }));
  await one({ spans });
  await open(page, sid(10_050));
  await expect(name(page)).toHaveText("step 10049");
  await expect(drawer(page)).toContainText("This span is past the first 10,000, so it isn’t in the list.");
  expect(await pairs(section(page, "Attributes"))).toEqual([["index", "10049"]]);
  await expect(page.locator(".trw-line")).toHaveText("The linked span isn’t among the spans shown.");

  await seed({ traces: [CHARGE] });
  await open(page, "00000000deadbeef");
  await expect(drawer(page)).toContainText("This span isn’t stored.");
});

test("12. HTML in the details and the search is text", async ({ page }) => {
  const html = '<img src=x onerror="window.hacked=1">';
  await signIn(page);
  await one({
    spans: [{
      span_id: sid(1), name: "run", start: TRACE_START, duration_ms: 20, status: "error", status_message: html, attributes: { [html]: html },
      events: [{ time: after(1), name: html, attributes: { k: html } }, { time: after(2), name: "exception", attributes: { "exception.type": html, "exception.message": html, "exception.stacktrace": html } }],
    }],
    logs: [{ id: "YQ", span_id: sid(1), timestamp: after(3), message: html, payload: html, attributes: { a: html } }],
  });
  await open(page, sid(1));
  await expect(section(page, "Exception")).toContainText(`${html}: ${html}`);
  await button(drawer(page), "Show stack trace").click();
  await section(page, "Logs").getByRole("button").first().click();
  await expect(drawer(page).locator(".trd-full pre")).toHaveText(html);
  await field(page).fill(html);
  await expect(count(page)).toHaveText("1 of 1");
  expect(await page.locator(".trp img").count()).toBe(0);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
});

test("13. no serious accessibility problem in the details and the search, light and dark", async ({ page }) => {
  test.setTimeout(120_000);
  const check = async (what: string, ready: Locator) => {
    await expect(ready).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`), what).toEqual([]);
  };
  await signIn(page);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await seed({ traces: [CHARGE] });
    await open(page, SPAN.stripe);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await button(drawer(page), "Show stack trace").click();
    await section(page, "Logs").getByRole("button").first().click();
    await check(`${theme} details`, drawer(page).locator(".trd-full pre"));
    await open(page);
    await field(page).fill("card_declined");
    await check(`${theme} search`, page.getByText("1 of 1", { exact: true }));
    await field(page).fill("refund_id");
    await check(`${theme} no match`, page.getByText("No spans match"));
    await seed({ traces: [CHARGE], delay_ms: { span: 9000 } });
    await open(page, SPAN.stripe);
    await check(`${theme} details loading`, drawer(page).getByRole("group", { name: "Loading span details" }));
    await seed({ traces: [CHARGE], fail: ["span"] });
    await open(page, SPAN.stripe);
    await check(`${theme} details failed`, page.getByText("Couldn’t load this span’s details"));
  }
});

test("14. the route handlers refuse another project, another trace and bad input", async ({ page }) => {
  await signIn(page);
  const other = "a".repeat(32);
  await seed({ traces: [CHARGE, { trace_id: other, logs: [{ id: "b3RoZXI", message: "elsewhere" }] }] });
  const get = async (path: string) => {
    const res = await page.request.get(`/api/projects/${path}`);
    return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
  };
  const notFound = { status: 404, body: { ok: false, code: "not_found" } };
  const T = `traces/${TRACE_ID}`;
  for (const part of [`spans/${SPAN.stripe}`, "search?q=card", `logs/${EXC_LOG.id}`]) {
    expect((await get(`shop/${T}/${part}`)).body.ok, part).toBe(true);
    expect(await get(`other-shop/${T}/${part}`), part).toEqual(notFound);
    expect(await get(`shop/traces/nope/${part}`), part).toEqual(notFound);
  }
  expect(await get(`shop/${T}/spans/NOPE`)).toEqual(notFound);
  expect(await get(`shop/${T}/logs/not%20a%20log`)).toEqual(notFound);
  expect(await get(`shop/${T}/logs/b3RoZXI`)).toEqual(notFound);
  expect((await get(`shop/traces/${other}/logs/b3RoZXI`)).status).toBe(200);
  for (const q of ["", "?q=", "?q=c", "?q=%20c%20", `?q=${"c".repeat(257)}`]) expect((await get(`shop/${T}/search${q}`)).status, q).toBe(422);
  expect((await get(`shop/${T}/spans/${SPAN.stripe}?start=yesterday`)).status).toBe(422);
});
