// Alignment pass on the onboarding screens (Supabase auth treatment): the brand panel sits right,
// the form column is centred in its pane, and every full-width control shares the column's two
// edges exactly. Geometry is measured, not eyeballed — a stray margin or padding on one control
// shows up here as a sub-pixel edge mismatch.
import { type Locator, type Page, expect, test } from "@playwright/test";

const EMAIL = "you@example.com";

const SCREENS: { name: string; path: string; title: string | RegExp }[] = [
  { name: "sign-in", path: "/sign-in", title: "Welcome back" },
  { name: "sign-up", path: "/sign-up", title: "Create your APILens account" },
  { name: "verify-sign-in", path: `/verify?${new URLSearchParams({ email: EMAIL, flow: "signin" })}`, title: "Check your inbox" },
  { name: "verify-sign-up", path: `/verify?${new URLSearchParams({ email: EMAIL, flow: "signup", retry_after: "30" })}`, title: "Check your inbox" },
  { name: "two-factor", path: "/auth/2fa", title: "Two-factor authentication" },
  { name: "recovery", path: `/auth/recovery?${new URLSearchParams({ email: EMAIL })}`, title: "Lost your device?" },
  // The outcome screens, which keep their icon badge: it carries the result.
  { name: "magic-link-problem", path: `/verify?${new URLSearchParams({ token: "ml_unknown", email: EMAIL })}`, title: /Link expired|couldn’t sign you in/ },
  { name: "recovery-status", path: "/auth/recovery/status?token=rc_unknown", title: /Link not valid|couldn’t load/ },
  { name: "recovery-cancel", path: "/auth/recovery/cancel?token=rc_unknown", title: /Link not valid|couldn’t load/ },
];

/** Controls meant to span the column. Each must match its left and right edges. */
const FULL_WIDTH = [".ob-in", ".au-btn-full", ".ob-or", ".ob-note"];

async function open(page: Page, path: string, title: string | RegExp) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
}

async function box(where: Locator) {
  const b = await where.boundingBox();
  if (!b) throw new Error("no box");
  return b;
}

const centre = (b: { x: number; width: number }) => b.x + b.width / 2;

test.describe("onboarding alignment", () => {
  for (const s of SCREENS) {
    test(`${s.name}: the column is centred and every full-width control shares its edges`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, s.path, s.title);

      const pane = await box(page.locator(".ob-fp"));
      const col = await box(page.locator(".ob-fbody .ob-col"));

      // The column is centred in the form pane.
      expect(Math.abs(centre(col) - centre(pane)), `${s.name} column off the pane's centre`).toBeLessThanOrEqual(1);

      // Every full-width control starts and ends on the column's edges.
      for (const sel of FULL_WIDTH) {
        const all = page.locator(`.ob-fbody .ob-col ${sel}`);
        for (let i = 0; i < (await all.count()); i++) {
          const el = all.nth(i);
          if (!(await el.isVisible())) continue;
          const b = await box(el);
          expect(Math.abs(b.x - col.x), `${s.name} ${sel}[${i}] left edge`).toBeLessThanOrEqual(1);
          expect(Math.abs(b.x + b.width - (col.x + col.width)), `${s.name} ${sel}[${i}] right edge`).toBeLessThanOrEqual(1);
        }
      }
    });
  }

  // The heading block has to breathe: with the icon badge gone, nothing else separates the lead
  // from the first control, and every screen reaches that control by a different route.
  for (const s of SCREENS) {
    test(`${s.name}: the lead is spaced off whatever follows it`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, s.path, s.title);

      const gap = await page.evaluate(() => {
        const lead = document.querySelector(".ob-h + .ob-p");
        if (!lead) return null;
        let el = lead.nextElementSibling as HTMLElement | null;
        while (el && el.getBoundingClientRect().height === 0) el = el.nextElementSibling as HTMLElement | null;
        if (!el) return null;
        // To the next block that paints — not into it: a <form>'s own label is part of the form,
        // not part of the gap.
        return Math.round(el.getBoundingClientRect().top - lead.getBoundingClientRect().bottom);
      });

      expect(gap, `${s.name} has no element after the lead`).not.toBeNull();
      expect(gap as number, `${s.name} gap under the lead`).toBeGreaterThanOrEqual(16);
      expect(gap as number, `${s.name} gap under the lead`).toBeLessThanOrEqual(28);
    });
  }

  test("sign-in: the brand panel is on the right at 480px, and hidden below 1100", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/sign-in", "Welcome back");

    const form = await box(page.locator(".ob-fp"));
    const panel = await box(page.locator(".ob-bp"));
    expect(panel.x, "panel should start after the form").toBeGreaterThan(form.x);
    expect(Math.abs(panel.width - 480), "panel width").toBeLessThanOrEqual(1);
    // The two panes meet with no gap and no overlap.
    expect(Math.abs(form.x + form.width - panel.x), "pane seam").toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(page.locator(".ob-bp")).toBeHidden();
    await expect(page.locator(".ob-mlogo")).toBeVisible();
  });

  test("sign-in: the heading block is centred and carries no icon badge", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/sign-in", "Welcome back");

    await expect(page.locator(".ob-badge")).toHaveCount(0);
    for (const sel of [".ob-h", ".ob-h + .ob-p"]) {
      await expect(page.locator(sel)).toHaveCSS("text-align", "center");
    }
  });

  // The numbers are Supabase's size table (constants.ts SIZE.height), not this screen's own:
  // a field is small (34) and the full-width actions are medium (38). control-scale.spec.ts holds
  // the table itself and checks the dashboard reads the same one.
  test("the Supabase control scale: 34px fields, 38px actions, 40x44 code cells", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/sign-in", "Welcome back");

    expect(Math.round((await box(page.locator(".ob-in"))).height), "email field").toBe(34);
    const actions = page.locator(".ob-fbody .au-btn-full");
    for (let i = 0; i < (await actions.count()); i++) {
      expect(Math.round((await box(actions.nth(i))).height), `action ${i}`).toBe(38);
    }

    await open(page, `/verify?${new URLSearchParams({ email: EMAIL, flow: "signin" })}`, "Check your inbox");
    const cell = await box(page.locator(".ob-code6 span").first());
    expect(Math.round(cell.width), "code cell width").toBe(40);
    expect(Math.round(cell.height), "code cell height").toBe(44);

    // The six cells are centred on the column, not pushed to one side.
    const row = await box(page.locator(".ob-code6"));
    const col = await box(page.locator(".ob-fbody .ob-col"));
    expect(Math.abs(centre(row) - centre(col)), "code row centre").toBeLessThanOrEqual(1);
  });

  // Welcome is the one onboarding screen behind a session, and the one that opts into the wide
  // column. Its cards and fields have to line up with each other, not just with the column.
  test.describe("welcome", () => {
    const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";

    async function signIn(page: Page) {
      const res = await fetch(`${IDENTITY}/__fake/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ next: "/onboarding/welcome", no_orgs: true }),
      });
      const { code } = (await res.json()) as { code: string };
      await page.goto(`/auth/callback?code=${code}`);
      await expect(page.getByRole("heading", { name: "Welcome to APILens" })).toBeVisible({ timeout: 20_000 });
    }

    test("the wide column is centred, ranged left, and 520px", async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await signIn(page);

      const pane = await box(page.locator(".ob-fp"));
      const col = await box(page.locator(".ob-fbody .ob-col"));
      expect(Math.round(col.width), "wide column width").toBe(520);
      expect(Math.abs(centre(col) - centre(pane)), "wide column off centre").toBeLessThanOrEqual(1);
      await expect(page.locator(".ob-h")).toHaveCSS("text-align", "left");
      await expect(page.locator(".ob-badge")).toHaveCount(0);
    });

    test("the field, the organization cards and the action share the column's edges", async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await signIn(page);

      const col = await box(page.locator(".ob-fbody .ob-col"));
      const edges: { what: string; b: { x: number; width: number } }[] = [
        { what: "name field", b: await box(page.locator(".ob-in").first()) },
        { what: "pick group", b: await box(page.locator(".wc-picks")) },
        { what: "action row", b: await box(page.locator(".wc-go")) },
      ];
      for (const { what, b } of edges) {
        expect(Math.abs(b.x - col.x), `${what} left edge`).toBeLessThanOrEqual(1);
        expect(Math.abs(b.x + b.width - (col.x + col.width)), `${what} right edge`).toBeLessThanOrEqual(1);
      }

      // Every organization card is the same width and starts on the same line.
      const picks = page.locator("[data-testid='welcome-org'], [data-testid='welcome-create']");
      const count = await picks.count();
      expect(count, "at least one organization card").toBeGreaterThan(0);
      const first = await box(picks.first());
      for (let i = 0; i < count; i++) {
        const b = await box(picks.nth(i));
        expect(Math.abs(b.x - first.x), `card ${i} left edge`).toBeLessThanOrEqual(0.5);
        expect(Math.abs(b.width - first.width), `card ${i} width`).toBeLessThanOrEqual(0.5);
      }
    });

    test("no sideways scroll at 390px, where the wide column collapses", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(over, `welcome overflows by ${over}px`).toBeLessThanOrEqual(0);
    });
  });

  for (const width of [1440, 1024, 390]) {
    test(`no screen scrolls sideways at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const s of SCREENS) {
        await open(page, s.path, s.title);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(over, `${s.name} overflows by ${over}px`).toBeLessThanOrEqual(0);
      }
    });
  }
});
