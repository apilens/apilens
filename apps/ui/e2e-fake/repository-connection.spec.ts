// The Repository connection (Incidents v2, ticket 18) against the fake identity: an instance admin
// creates the GitHub App through the manifest flow, an organization admin installs it on selected
// repositories, a project admin picks an app's repository from them, and a revoked installation
// shows the connection as broken. The fake serves GitHub's two browser pages
// (e2e-fake/fake-identity.ts, /__fake/github/*), so the redirects are real.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const ORG_PAGE = "/org/acme/repositories";

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next: string, role: "owner" | "admin" | "member" | "viewer" = "owner", capabilities?: string[]) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next, role, capabilities }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

test.afterEach(async () => {
  await post("/__fake/sections", {});
});

test("an instance admin creates the GitHub App through GitHub's manifest flow", async ({ page }) => {
  await post("/__fake/repository-connection", { instance_admin: true });
  await signIn(page, "/settings/github-app");
  await expect(page.getByRole("heading", { level: 1, name: "GitHub App", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Account settings" }).getByRole("link", { name: "GitHub App" })).toBeVisible();

  await page.getByLabel("GitHub address").fill("ftp://github.example.com");
  await page.getByRole("button", { name: "Create GitHub App" }).click();
  await expect(page.locator("#gh-base-err")).toContainText("must use https");

  await page.getByLabel("GitHub address").fill("https://github.com");
  await page.getByRole("button", { name: "Create GitHub App" }).click();
  // The browser went to the fake GitHub with the manifest and came back with a code.
  await expect(page.locator("#gh-app-status")).toContainText("GitHub App created: apilens-fake");
  await page.reload();
  await expect(page.locator("#gh-app-status")).toContainText("apilens-fake");
});

test("without being listed as an instance admin the page is hidden and the gap is named", async ({ page }) => {
  await post("/__fake/repository-connection", {});
  await signIn(page, "/settings");
  await expect(page.getByRole("navigation", { name: "Account settings" }).getByRole("link", { name: "GitHub App" })).toHaveCount(0);
  const hidden = await page.goto("/settings/github-app");
  expect(hidden?.status()).toBe(404);

  await page.goto(ORG_PAGE);
  await expect(page.locator("#repo-gap")).toContainText("GitHub App not created");
  await expect(page.getByRole("link", { name: "Create it" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Connect GitHub" })).toHaveCount(0);
});

test("an organization admin installs the App, sees the connection and removes it", async ({ page }) => {
  await post("/__fake/repository-connection", { app: true });
  await signIn(page, ORG_PAGE, "admin");
  await expect(page.getByRole("navigation", { name: "Organization settings" }).getByRole("link", { name: "Repositories" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText(/Not connected/)).toBeVisible();

  // GitHub's install page redirects to /github/installed, which connects and lands back here.
  await page.getByRole("link", { name: "Connect GitHub" }).click();
  await page.waitForURL((url) => url.pathname === ORG_PAGE);
  await expect(page.locator("#repo-status")).toContainText("Connected to acme-gh");

  await page.getByRole("button", { name: "Remove connection" }).click();
  await expect(page.getByText(/Not connected/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(/Not connected/)).toBeVisible();
});

test("a member sees why they can't connect repositories", async ({ page }) => {
  await post("/__fake/repository-connection", { app: true });
  await signIn(page, "/org/acme/general", "member");
  await expect(page.getByRole("navigation", { name: "Organization settings" }).getByRole("link", { name: "Repositories" })).toHaveCount(0);
  await page.goto(ORG_PAGE);
  await expect(page.getByText(/Only owners and admins can connect or remove/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Connect GitHub" })).toHaveCount(0);
});

test("a project admin picks an app's repository from the connection", async ({ page }) => {
  await post("/__fake/repository-connection", { app: true, connection: "active" });
  await signIn(page, "/project/shop/apps");
  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  const dialog = page.getByRole("dialog", { name: "Repository of Shop" });
  const picker = dialog.getByLabel("Connected repository");
  await expect(picker.locator("option")).toHaveText(["None, use the link below", "acme/shop", "acme/api"]);
  await picker.selectOption("acme/api");
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved the repository of Shop." })).toBeVisible();

  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  await expect(page.getByRole("dialog", { name: "Repository of Shop" }).getByLabel("Connected repository")).toHaveValue("acme/api");
});

test("an app has no picker without a connection", async ({ page }) => {
  await post("/__fake/repository-connection", { app: true });
  await signIn(page, "/project/shop/apps");
  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  const dialog = page.getByRole("dialog", { name: "Repository of Shop" });
  await expect(dialog.getByLabel("Repository", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Connected repository")).toHaveCount(0);
});

test("a revoked installation shows the connection as broken, in settings and in the picker", async ({ page }) => {
  await post("/__fake/repository-connection", { app: true, connection: "broken" });
  await signIn(page, ORG_PAGE, "owner");
  await expect(page.locator("#repo-status")).toContainText("broken");
  await expect(page.locator("#repo-status")).toHaveAttribute("role", "alert");
  await expect(page.getByRole("link", { name: "Connect again" })).toBeVisible();

  await page.goto("/project/shop/apps");
  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  const dialog = page.getByRole("dialog", { name: "Repository of Shop" });
  await expect(dialog.getByRole("alert")).toContainText("connection is broken");
  await expect(dialog.getByLabel("Connected repository")).toHaveCount(0);
});

// GitLab (Incidents v2, ticket 20): the organization registers its own OAuth application, and the
// fake serves GitLab's authorize page (/__fake/gitlab/oauth/authorize), so the redirect is real.
test("an organization admin connects GitLab through an OAuth application", async ({ page }) => {
  await post("/__fake/repository-connection", {});
  await signIn(page, ORG_PAGE, "admin");
  const card = page.getByRole("region", { name: "GitLab" });
  await expect(card.locator("#gitlab-redirect")).toHaveText(/\/gitlab\/authorized$/);
  await expect(card.getByText("read_api")).toBeVisible();

  await card.getByLabel("GitLab address").fill("https://gitlab.com/acme");
  await card.getByLabel("Application ID").fill("app-123");
  await card.getByLabel("Secret").fill("gloas-secret");
  await card.getByRole("button", { name: "Connect GitLab" }).click();
  await expect(card.locator("#gitlab-base-err")).toContainText("without a path");

  await card.getByLabel("GitLab address").fill("https://gitlab.com");
  await card.getByRole("button", { name: "Connect GitLab" }).click();
  // GitLab's authorize page redirects to /gitlab/authorized, which connects and lands back here.
  await page.waitForURL((url) => url.pathname === ORG_PAGE);
  await expect(page.locator("#gitlab-status")).toContainText("Connected to GitLab as acme-gl");
  await expect(page.getByRole("region", { name: "GitHub" })).toHaveCount(0);
  await expect(page.getByText("gloas-secret")).toHaveCount(0);

  await page.getByRole("button", { name: "Remove connection" }).click();
  await expect(page.getByRole("button", { name: "Connect GitLab" })).toBeVisible();
});

test("a GitLab connection whose token refresh failed shows as broken", async ({ page }) => {
  await post("/__fake/repository-connection", { kind: "gitlab", connection: "broken" });
  await signIn(page, ORG_PAGE, "owner");
  await expect(page.locator("#gitlab-status")).toHaveAttribute("role", "alert");
  await expect(page.locator("#gitlab-status")).toContainText("broken");
  await expect(page.getByRole("region", { name: "GitLab" }).getByRole("button", { name: "Connect GitLab" })).toBeVisible();
});

test("a project admin picks a GitLab repository for an app", async ({ page }) => {
  await post("/__fake/repository-connection", { kind: "gitlab", connection: "active", repositories: ["acme/backend/shop", "acme/api"] });
  await signIn(page, "/project/shop/apps");
  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  const dialog = page.getByRole("dialog", { name: "Repository of Shop" });
  const picker = dialog.getByLabel("Connected repository");
  await expect(picker.locator("option")).toHaveText(["None, use the link below", "acme/backend/shop", "acme/api"]);
  await picker.selectOption("acme/backend/shop");
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved the repository of Shop." })).toBeVisible();

  await page.getByRole("button", { name: "Actions for Shop" }).click();
  await page.getByRole("menuitem", { name: "Repository…" }).click();
  await expect(page.getByRole("dialog", { name: "Repository of Shop" }).getByLabel("Connected repository")).toHaveValue("acme/backend/shop");
});
