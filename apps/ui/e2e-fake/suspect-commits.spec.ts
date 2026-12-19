// Suspect commits (Incidents v2 ticket 19) against the fake identity: on the Issue page and under the
// Incident's Code row. Found with a partial search, Not known with its reason, pending, and the
// path mapping setup gap.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const PARTIAL = "0a1b2c3d-0000-4000-8000-000000000001";
const NO_COMMIT = "0a1b2c3d-0000-4000-8000-000000000002";
const PENDING = "0a1b2c3d-0000-4000-8000-000000000004";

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

test.describe("on the Issue page", () => {
  test.beforeEach(() => post("/__fake/sections", { errors: true }));
  test.afterEach(() => post("/__fake/sections", {}));

  test("a partial search lists the commits, the line match first, and says only 250 of 300 were checked", async ({ page }) => {
    await signIn(page, `/project/shop/errors/${PARTIAL}`);
    const block = page.getByRole("group", { name: "Suspect commits" });
    await expect(block).toContainText("Only the latest 250 of 300 commits were checked");
    const commits = block.getByRole("listitem");
    await expect(commits).toHaveCount(2);
    await expect(commits.nth(0)).toContainText("Reject empty order ids");
    await expect(commits.nth(0)).toContainText("Ada Lovelace");
    await expect(commits.nth(0)).toContainText("/app/orders.py:42");
    await expect(commits.nth(0)).toContainText("Last changed this line");
    await expect(commits.nth(0).getByRole("link", { name: "Reject empty order ids" })).toHaveAttribute("href", "https://github.com/acme/shop/commit/aaaa0003");
    await expect(commits.nth(1)).toContainText("Log order lookups");
    await expect(commits.nth(1)).toContainText("Changed this file");
    await expect(block.getByRole("link", { name: "Compare changes" })).toHaveAttribute("href", "https://github.com/acme/shop/compare/base0001...head0001");
  });

  test("an Issue whose Deploy has no commit is Not known and says how to fix it", async ({ page }) => {
    await signIn(page, `/project/shop/errors/${NO_COMMIT}`);
    const block = page.getByRole("group", { name: "Suspect commits" });
    await expect(block).toContainText("Not known: Deploys don't report their commit: set APILENS_COMMIT");
    await expect(block.getByRole("listitem")).toHaveCount(0);
  });

  test("an Issue the job has not answered yet says it is looking", async ({ page }) => {
    await signIn(page, `/project/shop/errors/${PENDING}`);
    await expect(page.getByRole("group", { name: "Suspect commits" })).toContainText("Looking for Suspect commits");
  });
});

test.describe("under the Incident's Code row", () => {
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
  const stack = {
    issue_id: PARTIAL,
    untrusted: true,
    raw: "",
    stack: { runtime: "python", exceptions: [{ relation: "raised", type: "KeyError", frames: [{ function: "load", file: "/app/orders.py", line: 42, in_app: true }] }] },
  };
  const suspects = {
    state: "found",
    partial: true,
    checked: 250,
    total: 300,
    reason: "Only the latest 250 of 300 commits were checked",
    commits: [{ sha: "aaaa0003", url: "https://github.com/acme/shop/commit/aaaa0003", message: "Reject empty order ids", author: "Ada Lovelace", time: "2026-12-01T08:00:00Z", file: "/app/orders.py", line: 42, match: "line" }],
    untrusted: true,
  };
  const found = { state: "found", reason: "/app/orders.py:42 in load", numbers: {}, stack };
  const diagnosis = (code: Record<string, unknown>) => ({
    origin: { state: "found", reason: "Failures start in Storefront", numbers: {} },
    suspect_deploy: { state: "found", reason: "v5 fails more than v4", numbers: {} },
    code,
  });

  test.beforeEach(async () => {
    await post("/__fake/alerts", { reset: true });
    await post("/__fake/sections", { incidents: true });
    await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
    await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
  });
  test.afterEach(() => post("/__fake/sections", {}));

  async function codeRow(page: Page, code: Record<string, unknown>) {
    await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis: diagnosis(code) } } });
    await signIn(page, "/project/shop/incidents/1");
    return page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem").filter({ hasText: "Code" }).first();
  }

  test("a partial search names the commits and the frame each touched", async ({ page }) => {
    const row = await codeRow(page, { ...found, suspects });
    const block = row.getByRole("group", { name: "Suspect commits" });
    await expect(block).toContainText("Only the latest 250 of 300 commits were checked");
    await expect(block).toContainText("Reject empty order ids");
    await expect(block).toContainText("/app/orders.py:42");
    await expect(block).toContainText("Last changed this line");
  });

  test("Not known gives its reason and a link to the setup", async ({ page }) => {
    const row = await codeRow(page, {
      ...found,
      suspects: { state: "not_known", reason: "No repository connection: connect GitHub and pick this app's repository", setup: { label: "Connect a repository", path: "/apps" }, partial: false, checked: 0, total: 0, commits: [], untrusted: true },
    });
    const block = row.getByRole("group", { name: "Suspect commits" });
    await expect(block).toContainText("Not known: No repository connection");
    await expect(block.getByRole("link", { name: "Connect a repository" })).toHaveAttribute("href", "/project/shop/apps");
  });

  test("a wrong path mapping is the setup gap of the row itself", async ({ page }) => {
    const reason = "Frame paths don't match the repository; set the path mapping";
    const row = await codeRow(page, {
      state: "not_known",
      reason,
      numbers: {},
      setup: { label: "Set the path mapping", path: "/apps" },
      stack,
      suspects: { state: "not_known", reason, gap: "path_mapping", setup: { label: "Set the path mapping", path: "/apps" }, partial: false, checked: 0, total: 0, commits: [], untrusted: true },
    });
    await expect(row).toContainText("Not known");
    await expect(row).toContainText(reason);
    await expect(row.getByRole("link", { name: "Set the path mapping" }).first()).toHaveAttribute("href", "/project/shop/apps");
  });

  test("a search the job has not answered yet says it is looking", async ({ page }) => {
    const row = await codeRow(page, { ...found, suspects: { state: "pending", partial: false, checked: 0, total: 0, commits: [], untrusted: true } });
    await expect(row.getByRole("group", { name: "Suspect commits" })).toContainText("Looking for Suspect commits");
  });

  test("suggests the member who wrote the suspect commit as owner, and assigns them in one click", async ({ page }) => {
    const graces = { ...suspects, commits: [{ ...suspects.commits[0], author: "Grace Hopper" }] };
    await codeRow(page, { ...found, suspects: graces });
    const suggest = page.getByRole("button", { name: "Assign Grace Hopper" });
    await expect(suggest).toBeVisible();
    await expect(page.getByText("who wrote the suspect commit")).toContainText("aaaa000");
    await suggest.click();
    await expect(suggest).toHaveCount(0);
    await expect(page.getByLabel("Assignee")).toHaveValue("00000000-0000-4000-8000-0000000000b2");
  });

  test("suggests no one when no member wrote a suspect commit", async ({ page }) => {
    await codeRow(page, { ...found, suspects });
    await expect(page.getByText("who wrote the suspect commit")).toHaveCount(0);
  });
});
