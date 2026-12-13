// Organization settings → Danger zone (#347) through the shared confirmation dialog (#802), keyboard
// only, against the fake identity (e2e-fake/fake-identity.ts). Each sign-in seeds its own org to delete.
import { randomUUID } from "node:crypto";
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";

async function signIn(page: Page, path: string, orgs: { slug: string; name: string }[] = [], only = false) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // `only`: these organizations and no other (no Acme), so deleting one can leave none.
    body: JSON.stringify({ next: path, role: "owner", orgs, ...(only ? { no_orgs: true } : {}) }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === path);
}

test("an owner deletes an organization with the keyboard alone", async ({ page }) => {
  const slug = `gone-${randomUUID().slice(0, 8)}`;
  const path = `/org/${slug}/general`;
  await signIn(page, path, [{ slug, name: "Gone Co" }]);

  const opener = page.getByRole("button", { name: "Delete organization" });
  const dialog = page.getByRole("dialog", { name: "Delete Gone Co?" });
  await opener.focus();

  // Opens with focus on Cancel; Escape cancels and focus returns to the opener.
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription(/stop being available to every member/);
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();

  // Cancel with the keyboard also returns focus.
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();

  // The action stays disabled until the slug is typed exactly (case matters).
  await page.keyboard.press("Enter");
  const field = dialog.getByLabel(`To confirm, type ${slug} below.`);
  const action = dialog.getByRole("button", { name: "Delete Gone Co" });
  await page.keyboard.press("Shift+Tab");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await page.keyboard.type(slug.toUpperCase());
  await expect(action).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(` ${slug} `);
  await expect(action).toBeEnabled();
  await page.keyboard.press("Enter");

  await page.waitForURL((url) => !url.pathname.startsWith(`/org/${slug}`));
  // Where it lands says what just happened, instead of an organization page with no word about it.
  await expect(page.getByRole("status").filter({ hasText: `Organization ${slug} was deleted.` })).toBeVisible();
});

// Deleting the only organization lands on Welcome, which offers to create one -- with the same name
// and address, now free. Without a word, that read as if the delete had not happened.
test("deleting the last organization lands on Welcome, which says it was deleted", async ({ page }) => {
  const slug = `last-${randomUUID().slice(0, 8)}`;
  await signIn(page, `/org/${slug}/general`, [{ slug, name: "Last Co" }], true);

  await page.getByRole("button", { name: "Delete organization" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Last Co?" });
  await dialog.getByLabel(`To confirm, type ${slug} below.`).fill(slug);
  await dialog.getByRole("button", { name: "Delete Last Co" }).click();

  await page.waitForURL((url) => url.pathname === "/onboarding/welcome");
  await expect(page.getByRole("status").filter({ hasText: `Organization ${slug} was deleted.` })).toBeVisible();
});

test("a failed deletion keeps the dialog open with the reason", async ({ page }) => {
  // The fake refuses to delete the seeded acme organization.
  await signIn(page, "/org/acme/general");
  await page.getByRole("button", { name: "Delete organization" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Acme?" });
  const field = dialog.getByLabel("To confirm, type acme below.");
  await field.fill("acme");
  await dialog.getByRole("button", { name: "Delete Acme" }).click();
  await expect(dialog.getByRole("alert")).not.toBeEmpty();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toBeVisible();
});
