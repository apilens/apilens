// One control scale across the whole app (Supabase's, #1061). Supabase draws Button and Input
// heights from one table (packages/ui/src/lib/constants.ts SIZE.height): tiny 26, small 34,
// medium 38. Input defaults to small — 34px on a fixed rounded-md (8px, --radius-md in
// apps/studio/styles/globals.css). Our .ah-btn already matches small exactly; the fields did not,
// and onboarding carried a third scale of its own. Measured, because the same class must not
// render one size on a settings page and another behind the auth wall.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";

/** Supabase SIZE.height small, the default for Input and what .ah-btn is already built to. */
const FIELD_H = 34;
/** Input's radius is a flat rounded-md at every size, unlike Button's size-scaled radius. */
const FIELD_R = 8;

async function signIn(page: Page, next: string, capabilities?: string[]) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(capabilities ? { next, capabilities } : { next }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

/** A control's rendered height and top-left radius, both in px. */
async function scaleOf(page: Page, selector: string) {
  const el = page.locator(selector).first();
  await expect(el).toBeVisible();
  return el.evaluate((node) => {
    const r = node.getBoundingClientRect();
    return { height: Math.round(r.height * 100) / 100, radius: Number.parseFloat(getComputedStyle(node).borderTopLeftRadius) };
  });
}

test.describe("one control scale", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  // The fields. Each is a different surface reaching for the same class.
  const FIELD_PAGES: { name: string; go: (page: Page) => Promise<void>; sel: string }[] = [
    { name: "account settings", go: (p) => signIn(p, "/settings"), sel: ".ob-in" },
    { name: "project settings", go: (p) => signIn(p, "/project/shop/settings"), sel: ".ob-in" },
    { name: "sign-in", go: async (p) => void (await p.goto("/sign-in")), sel: ".ob-in" },
  ];

  for (const { name, go, sel } of FIELD_PAGES) {
    test(`${name}: a text field is Supabase's small — ${FIELD_H}px on a ${FIELD_R}px radius`, async ({ page }) => {
      await go(page);
      const { height, radius } = await scaleOf(page, sel);
      expect(height, `${name} field height`).toBe(FIELD_H);
      expect(radius, `${name} field radius`).toBe(FIELD_R);
    });
  }

  // The defect this pins: one class, two surfaces, two sizes. Onboarding had its own scale, so a
  // field on /sign-in and the same field on /settings did not agree.
  test("the same field class is the same size behind and in front of the auth wall", async ({ page }) => {
    await page.goto("/sign-in");
    const auth = await scaleOf(page, ".ob-in");
    await signIn(page, "/settings");
    const dash = await scaleOf(page, ".ob-in");
    expect(auth, "sign-in vs settings field").toEqual(dash);
  });

  // The two button tiers the app actually renders, which were already right and must stay right
  // while the fields move. Supabase's Button defaults to tiny and its Input to small — the two
  // defaults genuinely differ, so a 26px button beside a 34px field is correct and is not
  // asserted here. (The default .ah-btn tier, 34px, renders only in the org empty state.)
  test("the button tiers stay on Supabase's table: --sm is tiny 26px", async ({ page }) => {
    await signIn(page, "/settings");
    const sm = await scaleOf(page, ".ah-btn--sm");
    expect(sm.height, "--sm button = SIZE.height tiny").toBe(26);
  });

  test("the full-width auth action is the table's medium, 38px", async ({ page }) => {
    await page.goto("/sign-in");
    const actions = page.locator(".ob-fbody .au-btn-full");
    const n = await actions.count();
    expect(n, "sign-in has full-width actions").toBeGreaterThan(0);
    for (let i = 0; i < n; i++) {
      const { height } = await scaleOf(page, `.ob-fbody .au-btn-full >> nth=${i}`);
      expect(height, `action ${i} = SIZE.height medium`).toBe(38);
    }
  });

  // Supabase's Input has no icon prop at all (packages/ui/src/components/shadcn/ui/input.tsx), so
  // no field anywhere renders a leading glyph inside the box.
  test("no text field carries a leading icon", async ({ page }) => {
    for (const go of [
      () => signIn(page, "/settings"),
      () => signIn(page, "/project/shop/settings"),
      async () => void (await page.goto("/sign-in")),
    ]) {
      await go();
      await expect(page.locator(".ob-in > .ob-ic")).toHaveCount(0);
    }
  });
});
