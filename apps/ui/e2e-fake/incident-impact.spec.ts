// Incident Impact (ticket 20) against the fake identity: the Incident's page lists its Affected
// consumers, the Anonymous traffic bucket with a nudge to report Consumers when most failures are
// anonymous, the endpoints affected and the peak failing share. `/__fake/alerts {impact}` seeds what
// the API would read from the raw requests.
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
  await page.waitForURL((url) => url.pathname === next);
}

const impact = (anonymousShare: number) => ({
  consumers: [
    { id: "acme", name: "Acme Corp", group: "enterprise", requests: 420, failures: 400, first_at: "2026-12-01T09:14:00Z", last_at: "2026-12-01T10:02:00Z" },
    { id: "globex", name: "Globex", group: "", requests: 90, failures: 12, first_at: "2026-12-01T09:20:00Z", last_at: "2026-12-01T09:58:00Z" },
  ],
  anonymous: { requests: 300, failures: 200, share: anonymousShare },
  endpoints: [
    { method: "POST", path: "/orders", requests: 500, failures: 420, failing_share: 0.84, p95_ms: 1250 },
    { method: "GET", path: "/cart", requests: 300, failures: 192, failing_share: 0.64, p95_ms: 310 },
  ],
  peak_failing_share: 0.97,
});

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("the incident page lists who and what was hurt", async ({ page }) => {
  await post("/__fake/alerts", { impact: { rule: "Checkout 5xx", value: impact(0.33) } });
  await signIn(page, "/project/shop/incidents/1");

  await expect(page.getByRole("heading", { name: "Impact" })).toBeVisible();
  const consumers = page.getByRole("table", { name: "Affected consumers" });
  await expect(consumers.getByRole("row")).toHaveCount(3);
  const acme = consumers.getByRole("row").filter({ hasText: "Acme Corp" });
  await expect(acme).toContainText("420");
  await expect(acme).toContainText("400");
  await expect(consumers.getByRole("row").filter({ hasText: "Globex" })).toContainText("12");

  const anonymous = page.getByRole("region", { name: "Anonymous traffic" });
  await expect(anonymous).toContainText("200 failures");
  await expect(anonymous).toContainText("33% of the failures");
  await expect(page.getByText(/Report Consumers from your SDK/)).toHaveCount(0);

  const endpoints = page.getByRole("table", { name: "Endpoints affected" });
  await expect(endpoints.getByRole("row").filter({ hasText: "/orders" })).toContainText("84%");
  await expect(endpoints.getByRole("row").filter({ hasText: "/orders" })).toContainText("1.25 s");
  await expect(page.getByText("Peak failing share")).toBeVisible();
  await expect(page.getByText("97%")).toBeVisible();
});

test("a high anonymous share nudges to report Consumers from the SDK", async ({ page }) => {
  await post("/__fake/alerts", { impact: { rule: "Checkout 5xx", value: impact(0.62) } });
  await signIn(page, "/project/shop/incidents/1");
  await expect(page.getByRole("region", { name: "Anonymous traffic" })).toContainText("Report Consumers from your SDK");
});

test("an incident with no failed requests in its window says so", async ({ page }) => {
  await signIn(page, "/project/shop/incidents/1");
  await expect(page.getByRole("heading", { name: "Impact" })).toBeVisible();
  await expect(page.getByText("No failed or degraded responses in this incident’s window.")).toBeVisible();
  await expect(page.getByRole("table", { name: "Affected consumers" })).toHaveCount(0);
});
