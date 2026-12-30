// The Apps design's twelve apps (Figma 5.15) for the fake identity: payments fails, email-worker is
// silent, search-api is slow, checkout-api degraded, the rest healthy.
const DAY_MIN = 1440;
const STEP = 30 * 60_000;

type Spec = { name: string; rpm: number; rate: number; p95: number; was: { rpm: number; rate: number; p95: number }; silent?: boolean };
const calm = (name: string, rpm: number, rate: number, p95: number): Spec => ({ name, rpm, rate, p95, was: { rpm: rpm * 0.96, rate, p95: p95 * 0.97 } });

const SPECS: Spec[] = [
  { name: "payments", rpm: 412, rate: 0.26, p95: 640, was: { rpm: 279, rate: 0.003, p95: 180 } },
  { name: "email-worker", rpm: 19.2, rate: 0, p95: 140, was: { rpm: 21, rate: 0, p95: 136 }, silent: true },
  { name: "search-api", rpm: 187, rate: 0, p95: 2000, was: { rpm: 180, rate: 0, p95: 200 } },
  { name: "checkout-api", rpm: 298, rate: 0.018, p95: 310, was: { rpm: 290, rate: 0.004, p95: 300 } },
  calm("orders-api", 356, 0.001, 92),
  calm("catalog-api", 331, 0, 48),
  calm("auth-api", 264, 0, 61),
  calm("cart-api", 142, 0.002, 77),
  calm("inventory", 96, 0, 54),
  calm("shipping", 41, 0.003, 183),
  calm("invoices", 18, 0, 129),
  calm("returns", 7, 0, 88),
];

const totals = (rpm: number, rate: number, p95: number) => {
  const requests = Math.round(rpm * DAY_MIN);
  const server_errors = Math.round(requests * rate);
  const client_errors = Math.round(requests * 0.012);
  return { requests, server_errors, client_errors, error_rate: (server_errors + client_errors) / requests, p95_ms: p95 };
};

function points(s: Spec, sum: ReturnType<typeof totals>, now: number) {
  const end = Math.ceil(now / STEP) * STEP;
  const weight = (i: number) => (s.silent && i > 41 ? 0 : 1 + 0.25 * Math.sin(i / 5) + 0.1 * Math.sin(i * 2.3));
  const all = Array.from({ length: 48 }, (_, i) => weight(i));
  const total = all.reduce((a, b) => a + b, 0);
  const failing = all.map((w, i) => (s.rate < 0.05 || i >= 34 ? w : 0));
  const failTotal = failing.reduce((a, b) => a + b, 0);
  return all.map((w, i) => ({
    ts: new Date(end - (48 - i) * STEP).toISOString(),
    requests: Math.round((sum.requests * w) / total),
    client_errors: Math.round((sum.client_errors * w) / total),
    server_errors: Math.round((sum.server_errors * failing[i]) / failTotal),
    p95_ms: s.rate >= 0.05 && i < 34 ? s.was.p95 : s.p95,
  }));
}

const ROUTES: Record<string, [string, string, number, number, number][]> = {
  payments: [["POST", "/charges", 0.474, 0.95, 910], ["POST", "/refunds", 0.07, 0.044, 720], ["GET", "/charges/{id}", 0.292, 0.004, 84], ["GET", "/payment-methods", 0.164, 0.002, 62]],
};

export async function seedApps(identity: string, now = Date.now()) {
  const apps = SPECS.map((s, i) => {
    const id = `00000000-0000-4000-8000-0000000000${String(i + 10)}`;
    const sum = totals(s.rpm, s.rate, s.p95);
    const seen = new Date(now - (s.silent ? 185 * 60_000 : 20_000)).toISOString();
    const status = s.silent ? "silent" : "reporting";
    const python = s.name === "email-worker";
    const routes = ROUTES[s.name] ?? [["GET", "/items/{id}", 0.6, 0.7, s.p95 * 0.8], ["POST", "/items", 0.4, 0.3, s.p95]];
    return {
      id,
      slug: s.name,
      name: s.name,
      status: {
        status,
        last_seen_at: seen,
        environments: [{ environment: "production", status, last_seen_at: seen, live_instances: s.silent ? 0 : 2 }],
        sdks: [{ name: python ? "apilenss" : "apilens-js-sdk", versions: [python ? "0.5.0" : "0.4.2"], latest_version: "", outdated_instances: 0 }],
        instances: s.silent
          ? [{
              instance_id: "i-1", environment: "production", sdk_name: "apilenss", sdk_version: "0.5.0", runtime: "python 3.13", release: "", commit: "", pod_name: "email-worker-59d7-r8pl",
              first_seen_at: new Date(now - 51 * 3_600_000).toISOString(), last_seen_at: seen, requests: null,
              resources: { cpu_pct: 22, mem_working_set: 505 * 1024 ** 2, mem_limit: 512 * 1024 ** 2, mem_pct: 98.6 },
            }]
          : [],
      },
      traffic: {
        summary: { ...sum, p50_ms: s.p95 / 4, p99_ms: s.p95 * 2, requests_per_minute: s.rpm, apdex: 0.95, previous: totals(s.was.rpm, s.was.rate, s.was.p95) },
        points: points(s, sum, now),
        endpoints: routes.map(([method, path, share, errs, p95]) => ({
          app_id: id, method, path, requests: Math.round(sum.requests * share), client_errors: Math.round(sum.client_errors * share), server_errors: Math.round(sum.server_errors * errs), error_rate: 0, p50_ms: p95 / 4, p95_ms: p95, apdex: 0.9,
        })),
      },
    };
  });
  const res = await fetch(`${identity}/__fake/apps`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apps }) });
  if (res.status !== 204) throw new Error(`seeding apps: ${res.status}`);
}
