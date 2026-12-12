// The Origin row of an Incident's Diagnosis (incidents v2, ADR 0018) against the fake identity: another
// app named with its share of the failing traces, and a Not known Origin listing its two candidates.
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

const notKnown = { state: "not_known", reason: "The Origin is not known", numbers: {} };
const payments = { app_id: "00000000-0000-0000-0000-0000000000a1", app: "Payments", traces: 8, share: 0.8 };
const gateway = { app_id: "00000000-0000-0000-0000-0000000000a2", app: "Storefront", traces: 2, share: 0.2 };

test.beforeEach(async () => {
  await post("/__fake/alerts", { reset: true });
  await post("/__fake/sections", { incidents: true });
  await post("/__fake/alerts", { rule: { name: "Checkout 5xx", metric: "server_errors" } });
  await post("/__fake/alerts", { trigger: { rule: "Checkout 5xx", value: 12, minutes_ago: 30 } });
});

test.afterEach(() => post("/__fake/sections", {}));

test("the Origin row names another app with its share of the failing traces", async ({ page }) => {
  const diagnosis = {
    origin: { state: "found", reason: "Failures start in Payments (80% of failing traces)", numbers: { share: 0.8 } },
    origin_detail: { ...payments, failing_traces: 10, candidates: [payments, gateway] },
    suspect_deploy: notKnown,
    code: notKnown,
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis } } });
  await signIn(page, "/project/shop/incidents/1");

  const row = page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem").nth(0);
  await expect(row).toContainText("Found");
  await expect(row).toContainText("Failures start in Payments (80% of failing traces)");
  await expect(row.getByLabel("Origin candidates")).toContainText("Payments 80% · Storefront 20% of 10 failing traces");
});

test("a Not known Origin lists its two candidates", async ({ page }) => {
  const even = [
    { ...payments, traces: 5, share: 0.5 },
    { app_id: "00000000-0000-0000-0000-0000000000a3", app: "Chatty", traces: 5, share: 0.5 },
  ];
  const diagnosis = {
    origin: { state: "not_known", reason: "Failures start in several places: Payments (50%), Chatty (50%)", numbers: {} },
    origin_detail: { ...even[0], failing_traces: 10, candidates: even },
    suspect_deploy: notKnown,
    code: notKnown,
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis } } });
  await signIn(page, "/project/shop/incidents/1");

  const row = page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem").nth(0);
  await expect(row).toContainText("Not known");
  await expect(row).toContainText("Failures start in several places");
  const candidates = row.getByLabel("Origin candidates");
  await expect(candidates).toContainText("Payments 50%");
  await expect(candidates).toContainText("Chatty 50%");
});

const paymentsIncident = {
  id: "00000000-0000-0000-0000-0000000000c1",
  ref: 12,
  reference: "INC-12",
  title: "Charge errors on Payments · production",
  state: "open",
  app: "Payments",
  kind: "origin",
};

test("the caller shows the likely origin Incident, with a link to it", async ({ page }) => {
  const diagnosis = {
    origin: { state: "found", reason: "Failures start in Payments (INC-12) (100% of failing traces)", numbers: { share: 1 } },
    origin_detail: { ...payments, share: 1, traces: 6, failing_traces: 6, candidates: [{ ...payments, share: 1, traces: 6 }], incident: { ...paymentsIncident, direction: "origin" } },
    suspect_deploy: notKnown,
    code: notKnown,
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis } } });
  await post("/__fake/alerts", { linked: { rule: "Checkout 5xx", value: [{ ...paymentsIncident, direction: "origin" }] } });
  await signIn(page, "/project/shop/incidents/1");

  const row = page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem").nth(0);
  await expect(row).toContainText("Failures start in Payments (INC-12)");
  await expect(row.getByRole("link", { name: "Likely origin: Payments INC-12" })).toHaveAttribute("href", /\/incidents\/12$/);
  await expect(page.getByText("Likely origin", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "INC-12", exact: true })).toHaveAttribute("href", /\/incidents\/12$/);
});

test("the Origin's Incident lists the Incidents it affects", async ({ page }) => {
  const chatty = { ...paymentsIncident, id: "00000000-0000-0000-0000-0000000000c2", ref: 3, reference: "INC-3", title: "Slow orders on Chatty", app: "Chatty", direction: "affects" };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: bundle } });
  await post("/__fake/alerts", { linked: { rule: "Checkout 5xx", value: [chatty] } });
  await signIn(page, "/project/shop/incidents/1");

  const affects = page.getByLabel("Affects");
  await expect(affects.getByRole("link", { name: "INC-3" })).toHaveAttribute("href", /\/incidents\/3$/);
  await expect(affects).toContainText("Chatty");
});

test("a Dependency Origin is named by its host, with the code ruled out as outside your code", async ({ page }) => {
  const stripe = { app_id: "00000000-0000-0000-0000-000000000000", app: "api.stripe.com", dependency: true, traces: 6, share: 1 };
  const diagnosis = {
    origin: { state: "found", reason: "Failures start in api.stripe.com (100% of failing traces)", numbers: { share: 1 } },
    origin_detail: { ...stripe, failing_traces: 6, candidates: [stripe] },
    suspect_deploy: { state: "not_known", reason: "This Dependency doesn't report to APILens", numbers: {} },
    code: {
      state: "ruled_out",
      reason: "The failure is outside your code, called from /app/billing/charge.py:42 in charge",
      numbers: {},
      stack: {
        issue_id: "00000000-0000-0000-0000-000000000001",
        untrusted: true,
        raw: "",
        stack: { runtime: "python", exceptions: [{ relation: "raised", type: "ValueError", frames: [{ file: "/app/billing/charge.py", line: 42, function: "charge", in_app: true }] }] },
      },
    },
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis } } });
  await signIn(page, "/project/shop/incidents/1");

  const rows = page.getByRole("region", { name: "Diagnosis" }).getByRole("listitem");
  await expect(rows.nth(0)).toContainText("Failures start in api.stripe.com");
  await expect(rows.nth(1)).toContainText("Not known");
  await expect(rows.nth(1)).toContainText("This Dependency doesn't report to APILens");
  await expect(rows.nth(2)).toContainText("Ruled out");
  await expect(rows.nth(2)).toContainText("outside your code");
  const frames = rows.nth(2).getByRole("list", { name: "Frames" }).getByRole("listitem");
  await expect(frames.nth(0)).toContainText("/app/billing/charge.py:42");
});

test("Incidents sharing a Dependency list each other with the combined Consumers", async ({ page }) => {
  const stripe = { app_id: "00000000-0000-0000-0000-000000000000", app: "api.stripe.com", dependency: true, traces: 6, share: 1 };
  const orders = { ...paymentsIncident, id: "00000000-0000-0000-0000-0000000000c3", ref: 14, reference: "INC-14", title: "Orders errors", app: "Orders", kind: "shared_dependency", direction: "peer" };
  const diagnosis = {
    origin: { state: "found", reason: "Failures start in api.stripe.com (100% of failing traces)", numbers: { share: 1 } },
    origin_detail: { ...stripe, failing_traces: 6, candidates: [stripe] },
    shared_dependency: { host: "api.stripe.com", incidents: 2, consumers: 3, anonymous: { requests: 4, failures: 2, share: 0.4 } },
    suspect_deploy: { state: "not_known", reason: "This Dependency doesn't report to APILens", numbers: {} },
    code: notKnown,
  };
  await post("/__fake/alerts", { evidence: { rule: "Checkout 5xx", value: { ...bundle, diagnosis, links: [orders] } } });
  await post("/__fake/alerts", { linked: { rule: "Checkout 5xx", value: [orders] } });
  await signIn(page, "/project/shop/incidents/1");

  const also = page.getByRole("region", { name: "Diagnosis" }).getByLabel("Also affected");
  await expect(also.getByRole("link", { name: "Orders (INC-14)" })).toHaveAttribute("href", /\/incidents\/14$/);
  await expect(also).toContainText("3 consumers across 2 Incidents, plus anonymous traffic");
  await expect(page.getByLabel("Shares a Dependency with").getByRole("link", { name: "INC-14" })).toHaveAttribute("href", /\/incidents\/14$/);
});
