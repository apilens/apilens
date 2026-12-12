// Inferred Deploys (ADR 0019) against the fake identity (e2e-fake/fake-identity.ts): the app page's
// Recent deploys and the Resources chart markers show Deploys no one reported (source "inferred",
// no URL), as `GET /deploys/changes?app=` answers what `/__fake/apps` {deploys} seeded. No email is
// sent by any test here.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const APP = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const APP_PAGE = "/project/shop/apps/checkout-api";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const side = { requests: 0, error_rate: 0, p95_ms: 0 };

const inferred = (release: string, commit: string, minutesAgo: number, previous_id?: string) => ({
  deployed_at: ago(minutesAgo),
  first_seen: ago(minutesAgo),
  last_seen: ago(1),
  source: "inferred",
  release,
  commit,
  environment: "production",
  url: "",
  app_id: APP,
  ...(previous_id ? { previous_id } : {}),
  before: side,
  after: side,
  after_partial: false,
});

async function seedApp(deploys: Record<string, unknown>[]) {
  const res = await fetch(`${IDENTITY}/__fake/apps`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apps: [
        {
          id: APP,
          slug: "checkout-api",
          name: "Checkout API",
          resources: "node",
          status: { status: "reporting", last_seen_at: ago(1), sdks: [{ name: "apilens-node", versions: ["0.4.0"], latest_version: "0.4.0", outdated_instances: 0 }] },
          traffic: { summary: { requests: 1000, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 10, p95_ms: 50, p99_ms: 90, requests_per_minute: 1 }, points: [], endpoints: [] },
          deploys,
        },
      ],
    }),
  });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next = APP_PAGE) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === APP_PAGE);
}

test.afterEach(async () => {
  await fetch(`${IDENTITY}/__fake/apps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apps: [] }) });
});

test("Recent deploys lists the Deploys inferred from requests, newest first", async ({ page }) => {
  await seedApp([inferred("v5", "9f3a2c1d5e6f7a8b", 20, "a"), inferred("v4", "1c2d3e4f5a6b7c8d", 60 * 5)]);
  await signIn(page);

  const table = page.getByRole("table", { name: "Recent deploys" });
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table.getByRole("row").nth(1)).toContainText("v5");
  await expect(table.getByRole("row").nth(2)).toContainText("v4");
  await expect(page.getByText("No deploys of this app")).toHaveCount(0);
});

test("the Resources charts mark each inferred Deploy", async ({ page }) => {
  await seedApp([inferred("v5", "9f3a2c1d5e6f7a8b", 20, "a"), inferred("v4", "1c2d3e4f5a6b7c8d", 60 * 5)]);
  await signIn(page, `${APP_PAGE}?tab=resources`);

  const marks = page.locator(".tr-marker--deploy title");
  await expect(marks.first()).toBeAttached();
  const titles = await marks.allTextContents();
  expect(titles).toContain("Deploy v5");
});

test("a Rollback is marked on Recent deploys and on the Resources charts", async ({ page }) => {
  await seedApp([{ ...inferred("v4", "1c2d3e4f5a6b7c8d", 5, "b"), rollback: true }, inferred("v5", "9f3a2c1d5e6f7a8b", 20, "a"), inferred("v4", "1c2d3e4f5a6b7c8d", 60 * 5)]);
  await signIn(page);

  const rows = page.getByRole("table", { name: "Recent deploys" }).getByRole("row");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(1)).toContainText("Rollback");
  await expect(rows.nth(2)).not.toContainText("Rollback");
  await expect(rows.nth(3)).not.toContainText("Rollback");

  await page.goto(`${APP_PAGE}?tab=resources`);
  await expect(page.locator(".tr-marker--deploy title").first()).toBeAttached();
  expect(await page.locator(".tr-marker--deploy title").allTextContents()).toContain("Rollback to v4");
});
