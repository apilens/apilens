// Source links (Incidents v2, ticket 09) against the fake identity: an app's repository and path
// mapping are edited on the Apps page, the Issue page's in-app frames link to the file and line at
// the occurrence's commit, and the Suspect deploy of an Incident links to the compare view.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const SHOP = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const ISSUE = "/project/shop/errors/0a1b2c3d-0000-4000-8000-000000000001";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string, capabilities?: string[]) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next, capabilities }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

test.afterEach(async () => {
  await post("/__fake/apps", { apps: [] });
  await post("/__fake/repository", {});
  await post("/__fake/sections", {});
  await post("/__fake/alerts", { reset: true });
});

test("a project admin edits an app's repository and path mapping on the Apps page, and the Issue's frames link out", async ({ page }) => {
  await post("/__fake/sections", { errors: true });
  await signIn(page, "/project/shop/apps");

  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  const dialog = page.getByRole("dialog", { name: "Repository of Shop" });
  await dialog.getByLabel("Repository", { exact: true }).fill("http://github.com/acme/shop");
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(dialog.getByRole("alert")).toContainText("must start with https://");

  await dialog.getByLabel("Repository", { exact: true }).fill("https://github.com/acme/shop");
  await dialog.getByLabel("Stack path prefix").fill("/app/");
  await dialog.getByLabel("Repository path prefix").fill("services/shop/");
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved the repository of Shop." })).toBeVisible();

  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  const again = page.getByRole("dialog", { name: "Repository of Shop" });
  await expect(again.getByLabel("Repository", { exact: true })).toHaveValue("https://github.com/acme/shop");
  await expect(again.getByLabel("Stack path prefix")).toHaveValue("/app/");
  await expect(again.getByLabel("Repository path prefix")).toHaveValue("services/shop/");
  await again.getByRole("button", { name: "Cancel" }).click();

  await page.goto(ISSUE);
  const raised = page.locator("#isd-exception .inc-exc").first();
  await expect(raised.getByRole("link", { name: "/app/orders.py:42" })).toHaveAttribute("href", "https://github.com/acme/shop/blob/c0ffee/services/shop/orders.py#L42");
  await raised.getByRole("button", { name: "Show all 2 frames" }).click();
  await expect(raised.getByRole("link", { name: /site-packages\/db\.py/ })).toHaveCount(0); // a library frame has no link
});

test("an app inherits the project's repository, and has no link without one", async ({ page }) => {
  await post("/__fake/sections", { errors: true });
  await signIn(page, ISSUE);
  await expect(page.locator("#isd-exception .inc-frames")).not.toHaveCount(0);
  await expect(page.locator('#isd-exception a[href^="https://"]')).toHaveCount(0);

  await post("/__fake/apps", { apps: [{ id: SHOP, slug: "shop", name: "Shop" }] });
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next: "/project/shop/settings/integrations" }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.getByLabel("Repository URL").fill("https://gitlab.com/acme/monorepo");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Repository link saved." })).toBeVisible();

  await page.goto(ISSUE);
  await expect(page.locator("#isd-exception").getByRole("link", { name: "/app/orders.py:42" })).toHaveAttribute("href", "https://gitlab.com/acme/monorepo/-/blob/c0ffee/app/orders.py#L42");
});

test("an editor cannot change the repository: the link is read-only", async ({ page }) => {
  await signIn(page, "/project/shop/settings/integrations", ["project.read", "project.update"]);
  await expect(page.getByText("Only project admins can change the repository link.")).toBeVisible();
  await expect(page.getByLabel("Repository URL")).toBeDisabled();
});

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

const candidate = {
  id: "1f",
  release: "v5",
  commit: "abcdef1234567",
  previous: "v4",
  deployed_at: "2026-12-01T08:50:00Z",
  state: "found",
  reason: "v5 fails 18% of requests on the failing endpoints, v4 fails 2%",
  basis: "side_by_side",
  suspect: true,
  numbers: { new_requests: 100, new_failures: 18, new_rate: 0.18, previous_requests: 200, previous_failures: 4, previous_rate: 0.02 },
};

const frame = (file: string, line: number, inApp: boolean, url?: string) => ({ function: "charge", file, line, in_app: inApp, ...(url ? { url } : {}) });

function diagnosis(compareUrl?: string) {
  return {
    origin: { state: "found", reason: "Failures start in Storefront", numbers: {} },
    suspect_deploy: { state: "found", reason: candidate.reason, numbers: candidate.numbers },
    code: {
      state: "found",
      reason: "/app/billing/charge.py:42 in charge",
      numbers: {},
      stack: {
        issue_id: "0a1b2c3d-0000-4000-8000-000000000001",
        untrusted: true,
        links: { repository: "https://github.com/acme/shop", commit: "c0ffee" },
        stack: {
          runtime: "python",
          exceptions: [{ relation: "raised", type: "ValueError", message: "declined", frames: [frame("/app/billing/charge.py", 42, true, "https://github.com/acme/shop/blob/c0ffee/app/billing/charge.py#L42"), frame("/lib/stripe/api.py", 9, false)] }],
        },
      },
    },
    deploys: [{ ...candidate, ...(compareUrl ? { compare_url: compareUrl } : {}) }],
  };
}

test.describe("an Incident's Diagnosis", () => {
  test.beforeEach(async () => {
    await post("/__fake/alerts", { reset: true });
    await post("/__fake/sections", { incidents: true });
    await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
    await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
  });

  test("links the Code frame to its file and the Suspect deploy to the compare view", async ({ page }) => {
    await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis: diagnosis("https://github.com/acme/shop/compare/c0de0...abcdef1") } } });
    await signIn(page, "/project/shop/incidents/1");
    const section = page.getByRole("region", { name: "Diagnosis" });
    await expect(section.getByRole("link", { name: "Compare changes" })).toHaveAttribute("href", "https://github.com/acme/shop/compare/c0de0...abcdef1");
    const frames = section.getByRole("list", { name: "Frames" }).getByRole("listitem");
    await expect(frames.nth(0).getByRole("link", { name: "/app/billing/charge.py:42" })).toHaveAttribute("href", "https://github.com/acme/shop/blob/c0ffee/app/billing/charge.py#L42");
    await expect(frames.nth(1).getByRole("link")).toHaveCount(0);
  });

  test("shows no link without a compare URL", async ({ page }) => {
    const noLinks = diagnosis();
    const stack = noLinks.code.stack;
    stack.links = undefined as never;
    stack.stack.exceptions[0].frames[0] = frame("/app/billing/charge.py", 42, true);
    await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis: noLinks } } });
    await signIn(page, "/project/shop/incidents/1");
    const section = page.getByRole("region", { name: "Diagnosis" });
    await expect(section.getByRole("link", { name: "Compare changes" })).toHaveCount(0);
    await expect(section.getByRole("list", { name: "Frames" }).getByRole("link")).toHaveCount(0);
  });
});
