// The sidebar (Figma 4.5): open or collapsed by the button at its foot or `[`, remembered, and never
// changed by hovering. Against the fake identity (e2e-fake/fake-identity.ts).
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";

async function signIn(page: Page, next = "/project/shop/traffic") {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next);
}

const sidebar = (page: Page) => page.getByRole("complementary", { name: "Sidebar" });
const width = async (page: Page) => (await sidebar(page).boundingBox())?.width;
const collapse = (page: Page) => page.getByRole("button", { name: "Collapse sidebar" });
const expand = (page: Page) => page.getByRole("button", { name: "Expand sidebar" });

test("starts open; one button collapses and opens it from the same spot", async ({ page }) => {
  await signIn(page);
  expect(await width(page)).toBe(232);
  await expect(sidebar(page).getByRole("link", { name: "Traffic", exact: true })).toHaveAttribute("aria-current", "page");
  const at = await collapse(page).boundingBox();
  await collapse(page).click();
  await expect.poll(() => width(page)).toBe(48);
  // The same spot; only its width follows the sidebar.
  expect(await expand(page).boundingBox()).toMatchObject({ x: at?.x, y: at?.y, height: at?.height });
  await expand(page).click();
  await expect.poll(() => width(page)).toBe(232);
});

test("Access and Project settings sit right under the pages; only Collapse is at the bottom", async ({ page }) => {
  await signIn(page);
  const box = async (name: string) => (await sidebar(page).getByRole("link", { name, exact: true }).boundingBox())?.y ?? 0;
  // Measured from the last area (Traces, folded while Traffic is open), not from Traffic: each
  // area adds its row between the pages and Access.
  const traces = (await sidebar(page).getByText("Traces", { exact: true }).first().boundingBox())?.y ?? 0;
  expect((await box("Access")) - traces).toBeLessThan(70);
  expect((await box("Project settings")) - (await box("Access"))).toBeLessThan(40);
  const bottom = await collapse(page).boundingBox();
  expect(page.viewportSize()?.height ?? 0).toBeLessThan((bottom?.y ?? 0) + 50);
});

test("hovering never changes the width; it only names the icon", async ({ page }) => {
  await signIn(page);
  await collapse(page).click();
  const access = sidebar(page).getByRole("link", { name: "Access", exact: true });
  await access.hover();
  await expect.poll(() => access.evaluate((el) => getComputedStyle(el, "::after").opacity)).toBe("1");
  expect(await width(page)).toBe(48);
});

test("the choice survives a reload without flashing open, and moving to another page", async ({ page }) => {
  await signIn(page);
  await collapse(page).click();
  // Before React runs, the server's HTML is already narrow.
  await page.route("**/_next/**/*.js*", (r) => r.abort());
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => width(page)).toBe(48);
  await page.unroute("**/_next/**/*.js*");
  await page.reload();
  await expect(expand(page)).toBeVisible();
  await sidebar(page).getByRole("link", { name: "Access", exact: true }).click();
  await page.waitForURL("**/project/shop/access**");
  expect(await width(page)).toBe(48);
});

test("collapsed, an area opens its pages in a menu; Escape returns to its icon", async ({ page }) => {
  await signIn(page);
  await collapse(page).click();
  const api = sidebar(page).getByRole("button", { name: "API" });
  await api.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("dialog", { name: "API pages" });
  await expect(menu.getByRole("link", { name: "Explore" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(api).toBeFocused();
  await api.click();
  // The row's hidden label must not scroll the icons sideways.
  const left = async (name: string, role: "button" | "link") => (await sidebar(page).getByRole(role, { name, exact: true }).boundingBox())?.x;
  expect(await left("API", "button")).toBe(await left("Access", "link"));
  await menu.getByRole("link", { name: "Explore" }).click();
  await page.waitForURL("**/project/shop/explore**");
  await expect(menu).toBeHidden();
  expect(await width(page)).toBe(48);
});

test("collapsed, pointing at an area opens its pages; leaving closes them", async ({ page }) => {
  await signIn(page);
  await collapse(page).click();
  const api = sidebar(page).getByRole("button", { name: "API" });
  const menu = page.getByRole("dialog", { name: "API pages" });
  await api.hover();
  await expect(menu).toBeVisible();
  await api.click(); // A click must not close what hovering opened.
  await expect(menu).toBeVisible();
  // Across the gap into the menu, slowly, it stays open.
  const to = await menu.getByRole("link", { name: "Explore" }).boundingBox();
  if (!to) throw new Error("no Explore link");
  await page.mouse.move(to.x + 20, to.y + 10, { steps: 12 });
  await page.waitForTimeout(400);
  await expect(menu).toBeVisible();
  expect(await width(page)).toBe(48);
  await page.mouse.move(900, 600);
  await expect(menu).toBeHidden();
  await api.hover();
  await menu.getByRole("link", { name: "Explore" }).click();
  await page.waitForURL("**/project/shop/explore**");
  await expect(menu).toBeHidden();
});

test("[ toggles it, but not while typing", async ({ page }) => {
  await signIn(page);
  await expect(collapse(page)).toBeVisible();
  await page.keyboard.press("[");
  await expect(expand(page)).toBeVisible();
  await page.evaluate(() => document.body.appendChild(document.createElement("input")).focus());
  await page.keyboard.press("[");
  await expect(expand(page)).toBeVisible();
});

test("someone who had Expand on hover keeps the narrow sidebar", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("apilens.sidebar.mode", "hover"));
  await signIn(page);
  await expect(expand(page)).toBeVisible();
  expect(await width(page)).toBe(48);
});

test("on a phone the drawer shows names, even when collapsed on desktop", async ({ page }) => {
  await signIn(page);
  await collapse(page).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(expand(page)).toBeHidden();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await sidebar(page).getByRole("link", { name: "Explore", exact: true }).click();
  await page.waitForURL("**/project/shop/explore**");
});

test("looks right in both themes", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (m) => m.type() === "error" && /hydrat|script tag/i.test(m.text()) && problems.push(m.text()));
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await page.reload();
    await collapse(page).hover();
    await page.waitForTimeout(600);
    await page.screenshot({ path: test.info().outputPath(`${theme}-open.png`) });
    await collapse(page).click();
    await sidebar(page).getByRole("button", { name: "API" }).click();
    await expect(page.getByRole("dialog", { name: "API pages" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`${theme}-collapsed.png`) });
    await page.keyboard.press("Escape");
    await expand(page).click();
  }
  expect(problems).toEqual([]);
});
