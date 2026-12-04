// Incident Evidence (ticket 22) against the fake identity: the samples with their trace waterfall, the
// metric curve with its Alert band, the links to Explore, the Errors page, the endpoint and the app, and
// the note an Incident without Evidence shows. `/__fake/alerts {evidence}` seeds what the capture job stores.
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

const request = (method: string, path: string, status: number, ms: number, extra: Record<string, unknown> = {}) => ({
  timestamp: "2026-12-01T09:05:00Z",
  app_id: "0a1b2c3d-0000-4000-8000-000000000001",
  method,
  path,
  raw_path: path,
  status_code: status,
  response_time_ms: ms,
  consumer_id: "c1",
  release: "v2",
  instance: "i-1",
  request_headers: "",
  request_payload: "",
  response_headers: "",
  response_payload: "",
  trace_id: "0".repeat(32),
  span_id: "1".repeat(16),
  ...extra,
});

const span = (id: string, parent: string, name: string, offsetMs: number, ms: number, status = "ok") => ({
  span_id: id,
  parent_span_id: parent,
  name,
  kind: "server",
  service_name: "storefront",
  start: new Date(Date.parse("2026-12-01T09:05:00Z") + offsetMs).toISOString(),
  duration_ms: ms,
  status,
  status_code: 0,
  status_message: "",
  attributes: {},
  events: [],
});

const evidence = {
  captured: true,
  version: 1,
  versions: [1],
  schema_version: 1,
  captured_at: "2026-12-01T09:45:00Z",
  frozen: true,
  redaction_version: "p1-0123456789ab",
  window: { start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:40:00Z" },
  breakdowns: { dimensions: [] },
  samples: [
    { role: "first", request: request("GET", "/cart", 503, 40), trace: [] },
    {
      role: "worst",
      request: request("POST", "/pay", 500, 900, { request_payload: '{"card_number":"[redacted]","note":"ok"}' }),
      trace: [span("1".repeat(16), "", "POST /pay", 0, 900, "error"), span("2".repeat(16), "1".repeat(16), "SELECT payments", 100, 700)],
    },
    { role: "latest", request: request("GET", "/cart", 502, 60), trace: [] },
  ],
  curve: {
    resolution_s: 60,
    windows: [
      {
        around: "incident",
        from: "2026-12-01T08:30:00Z",
        to: "2026-12-01T10:10:00Z",
        points: [
          { t: "2026-12-01T09:00:00Z", requests: 40, failures: 2, p95_ms: 30 },
          { t: "2026-12-01T09:05:00Z", requests: 60, failures: 40, p95_ms: 900 },
        ],
      },
    ],
    alert_bands: [{ alert_id: "a1", name: "Checkout 5xx", start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:40:00Z" }],
  },
  affected_consumers: { consumers: [], count: 0, anonymous: { requests: 0, failures: 0, share: 0 } },
  issues: [],
  truncated: false,
};

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("the samples show their redacted bodies and the trace as a waterfall", async ({ page }) => {
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: evidence } });
  await signIn(page, "/project/shop/incidents/1");

  await expect(page.getByRole("heading", { name: "Evidence" })).toBeVisible();
  await expect(page.getByText(/Version 1 · frozen when the incident resolved/)).toBeVisible();
  for (const label of ["First failing request", "Latest failing request", "Worst failing request"]) {
    await expect(page.getByRole("region", { name: label })).toBeVisible();
  }
  const worst = page.getByRole("region", { name: "Worst failing request" });
  await expect(worst).toContainText("POST /pay");
  await worst.getByText("Request body").click();
  await expect(worst).toContainText('"card_number":"[redacted]"');
  const trace = page.getByRole("list", { name: "Trace of the worst failing request" });
  await expect(trace.getByRole("listitem")).toHaveCount(2);
  await expect(trace.getByRole("listitem").nth(0)).toContainText("POST /pay");
  await expect(trace.getByRole("listitem").nth(1)).toContainText("SELECT payments");
});

test("the metric curve shows its Alert band", async ({ page }) => {
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: evidence } });
  await signIn(page, "/project/shop/incidents/1");

  const curve = page.getByRole("img", { name: "Metric curve around the incident" });
  await expect(curve).toBeVisible();
  await expect(curve.locator("rect.inc-curve__band")).toHaveCount(1);
  await expect(curve.locator("polyline")).toHaveCount(2);
});

test("the links open Explore, Errors and the endpoint over the Incident's window", async ({ page }) => {
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: evidence } });
  await signIn(page, "/project/shop/incidents/1");

  const links = page.getByRole("navigation", { name: "Evidence links" });
  const explore = await links.getByRole("link", { name: "See the requests in Explore" }).getAttribute("href");
  expect(explore).toMatch(/^\/project\/shop\/explore\?/);
  expect(explore).toContain("from=");
  expect(explore).toContain("to=");
  expect(await links.getByRole("link", { name: "Open in Errors" }).getAttribute("href")).toMatch(/^\/project\/shop\/errors/);
  const endpoint = await links.getByRole("link", { name: "Endpoint POST /pay" }).getAttribute("href");
  expect(endpoint).toContain("path=%2Fpay");
});

test("an Incident with no Evidence yet says so", async ({ page }) => {
  await signIn(page, "/project/shop/incidents/1");
  await expect(page.getByRole("heading", { name: "Evidence" })).toBeVisible();
  await expect(page.getByText(/Evidence is captured when the incident opens/)).toBeVisible();
});
