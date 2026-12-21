// The Diagnosis section of an Incident (incidents v2) against the fake identity: two rows,
// Origin and Code, each with its state and reason and, when there is one, a setup link.
// A version 1 Incident, whose Evidence has no Diagnosis, shows no section.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

const bundle = {
  captured: true,
  version: 1,
  versions: [1],
  schema_version: 2,
  captured_at: "2026-12-01T09:45:00Z",
  frozen: false,
  redaction_version: "p1-0123456789ab",
  window: { start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:40:00Z" },
  breakdowns: { dimensions: [] },
  samples: [],
  curve: { resolution_s: 60, windows: [], alert_bands: [] },
  affected_consumers: { consumers: [], count: 0, anonymous: { requests: 0, failures: 0, share: 0 } },
  issues: [],
  truncated: false,
};

const diagnosis = {
  origin: { state: "found", reason: "Failures start in Storefront", numbers: { failing_requests: 412 } },
  code: { state: "not_known", reason: "The Incident has no Cause", numbers: {} },
};

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("the Diagnosis shows two rows, each with its state and reason, and a setup link", async ({ page }) => {
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis } } });
  await signIn(page, "/project/shop/incidents/1");

  const section = page.getByRole("region", { name: "Diagnosis" });
  await expect(section).toBeVisible();
  const rows = section.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Origin");
  await expect(rows.nth(0)).toContainText("Found");
  await expect(rows.nth(0)).toContainText("Failures start in Storefront");
  await expect(rows.nth(1)).toContainText("Code");
  await expect(rows.nth(1)).toContainText("Not known");
  await expect(rows.nth(1)).toContainText("The Incident has no Cause");

  await expect(page.locator(".inc-main > section").first()).toHaveAccessibleName("Diagnosis");
});

test("the Code row of a minified frame says the source map is not uploaded and links to the setup", async ({ page }) => {
  const code = {
    state: "not_known",
    reason: "Source map not uploaded",
    numbers: {},
    setup: { label: "Set up source maps", path: "/settings/sdk" },
    stack: {
      issue_id: "0a1b2c3d-0000-4000-8000-000000000004",
      untrusted: true,
      raw: "",
      stack: { runtime: "node", exceptions: [{ relation: "raised", type: "Error", frames: [{ function: "u", file: "/app/dist/orders.min.js", line: 1, in_app: true, source_map_missing: true }] }] },
    },
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis: { ...diagnosis, code } } } });
  await signIn(page, "/project/shop/incidents/1");

  const row = page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem").nth(1);
  await expect(row).toContainText("Source map not uploaded");
  await expect(row.getByRole("link", { name: "Set up source maps" })).toHaveAttribute("href", "/project/shop/settings/sdk");
  await expect(row.getByRole("list", { name: "Frames" })).toContainText("Source map not uploaded");
});

test("a version 1 Incident shows no Diagnosis section", async ({ page }) => {
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, schema_version: 1 } } });
  await signIn(page, "/project/shop/incidents/1");

  await expect(page.getByRole("heading", { name: "Failures over time" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Diagnosis" })).toHaveCount(0);
});

test("the Code row lists the Cause's frames, in-app first, and links to the side-column Cause", async ({ page }) => {
  const frame = (file: string, line: number, fn: string, in_app: boolean) => ({ file, line, function: fn, in_app });
  const code = {
    state: "found",
    reason: "/app/billing/charge.py:42 in charge",
    numbers: {},
    stack: {
      issue_id: "00000000-0000-0000-0000-000000000001",
      untrusted: true,
      raw: "Traceback (most recent call last):",
      stack: {
        runtime: "python",
        exceptions: [
          {
            relation: "raised",
            type: "ValueError",
            frames: [frame("/lib/stripe/api.py", 9, "post", false), frame("/app/billing/charge.py", 42, "charge", true), frame("/app/views.py", 7, "pay", true)],
          },
        ],
      },
    },
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis: { ...diagnosis, code } } } });
  await signIn(page, "/project/shop/incidents/1");

  const row = page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem").nth(1);
  await expect(row).toContainText("Found");
  const frames = row.getByRole("list", { name: "Frames" }).getByRole("listitem");
  await expect(frames).toHaveCount(3);
  await expect(frames.nth(0)).toContainText("/app/billing/charge.py:42");
  await expect(frames.nth(0)).toHaveAttribute("data-top", "true");
  await expect(frames.nth(1)).toContainText("/app/views.py:7");
  await expect(frames.nth(2)).toContainText("/lib/stripe/api.py:9");
  await expect(frames.nth(2)).toHaveAttribute("data-in-app", "false");
  await expect(row.getByRole("link", { name: "See the Cause" })).toHaveAttribute("href", "#cause");
});
