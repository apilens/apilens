// The request drawer's Services tab shows the outbound calls the SDKs record (span kind "http")
// against the fake identity (e2e-fake/fake-identity.ts), which plays the query role. No email is sent.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = "http://localhost:18080";
const PAGE = "/project/shop/explore";

const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const T0 = at(300);
const ROOT = "00f067aa0ba902b7";

const ROW = {
  id: "req-out",
  timestamp: T0,
  app_id: "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d",
  method: "POST",
  path: "/checkout",
  raw_path: "/checkout",
  status_code: 200,
  response_time_ms: 120,
  environment: "production",
  ip_address: "203.0.113.7",
  consumer_id: "",
  consumer_name: "",
  sampled: true,
  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
  detail: {
    request: { span_id: ROOT, user_agent: "curl/8.7.1", ip_address: "203.0.113.7", base_url: "https://api.example.com" },
    spans: [
      { span_id: ROOT, parent_span_id: "", name: "POST /checkout", kind: "server", service_name: "shop", start: T0, duration_ms: 120, status: "ok", status_code: 200, attributes: {} },
      {
        span_id: "out1",
        parent_span_id: ROOT,
        name: "GET",
        kind: "http",
        service_name: "shop",
        start: T0,
        duration_ms: 40,
        status: "ok",
        status_code: 200,
        attributes: { "http.request.method": "GET", "url.full": "https://api.stripe.com/v1/charges" },
      },
    ],
    logs: [],
  },
};

async function hook(path: string, body: unknown) {
  const res = await fetch(`${IDENTITY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.status).toBe(204);
}

async function signIn(page: Page, next = PAGE) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ next }) });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === new URL(next, "http://x").pathname);
}

test.afterEach(async () => {
  await hook("/__fake/requests", { project: "shop", rows: null });
});

test("the Services tab shows the outbound call to a Dependency", async ({ page }) => {
  await hook("/__fake/requests", { project: "shop", rows: [ROW] });
  await signIn(page);
  await page.getByRole("grid", { name: "Requests" }).locator('[data-index="0"]').click();
  const drawer = page.getByRole("dialog");
  await drawer.getByRole("tab", { name: "Services" }).click();
  const map = drawer.getByRole("list", { name: "Service map" });
  await expect(map.getByText("api.stripe.com")).toBeVisible();
  await expect(map.getByText("GET /v1/charges")).toBeVisible();
});
