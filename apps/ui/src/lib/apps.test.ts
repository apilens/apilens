import { describe, expect, it } from "vitest";
import { appFacets, appRows, appState, appsHref, attentionText, beforeWords, filterRows, parseAppsFilter, parseLayout, quietFor, sdkText, stateNumber, stateShort, stateText, worstEndpoints } from "./apps";
import type { AppTraffic, EndpointTraffic } from "./identity";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const app = (o: Partial<AppTraffic> = {}): AppTraffic => ({
  app_id: "a", slug: "a", name: "a", requests: 1000, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 10, p95_ms: 100, p99_ms: 200,
  requests_per_minute: 1, apdex: 1, points: [],
  previous: { requests: 1000, client_errors: 0, server_errors: 3, error_rate: 0.003, p95_ms: 100 },
  reporting: { status: "reporting", last_seen_at: ago(1), environments: [], sdks: [] },
  ...o,
});
const text = (o: Partial<AppTraffic>, env = "") => stateText(appState(app(o), env, NOW));

describe("appState", () => {
  it("counts only 5xx, at 1% and 5%", () => {
    expect(text({ client_errors: 900, error_rate: 0.9 })).toBe("Healthy");
    expect(text({ server_errors: 9 })).toBe("Healthy");
    expect(text({ server_errors: 10 })).toBe("Degraded · 5xx rose from 0.3% to 1.0%");
    expect(text({ server_errors: 50 })).toBe("Failing · 5xx rose from 0.3% to 5.0%");
  });
  it("never says rose without a lower rate before", () => {
    expect(text({ server_errors: 260, previous: undefined })).toBe("Failing · 5xx is 26.0%");
    expect(text({ server_errors: 60, previous: { requests: 10, client_errors: 0, server_errors: 5, error_rate: 0.5, p95_ms: 1 } })).toBe("Failing · 5xx is 6.0%");
  });
  it("is slow at double the p95, not for a few milliseconds", () => {
    expect(text({ p95_ms: 200 })).toBe("Degraded · p95 rose from 100 ms to 200 ms");
    expect(text({ p95_ms: 199 })).toBe("Healthy");
    expect(text({ p95_ms: 30, previous: { requests: 9, client_errors: 0, server_errors: 0, error_rate: 0, p95_ms: 10 } })).toBe("Healthy");
  });
  it("puts a silent app before its error rate, and reads the picked environment", () => {
    const reporting = { status: "reporting" as const, last_seen_at: ago(1), sdks: [], environments: [{ environment: "production", status: "silent" as const, last_seen_at: ago(185) }] };
    expect(text({ reporting, server_errors: 900 }, "production")).toBe("Silent · last heartbeat 3 h ago");
    expect(text({ reporting })).toBe("Healthy");
    expect(text({ reporting, requests: 0 }, "staging")).toBe("No data from staging");
  });
  it("tells no requests from no data", () => {
    expect(text({ requests: 0 })).toBe("No requests");
    expect(text({ requests: 0, reporting: { status: "never", last_seen_at: null, environments: [], sdks: [] } })).toBe("No data yet");
    expect(text({ reporting: undefined })).toBe("Healthy");
  });
});

it("orders worst first, then the busiest, and counts who needs attention", () => {
  const rows = appRows([app({ name: "ok" }), app({ name: "busy", requests: 5000 }), app({ name: "slow", p95_ms: 900 }), app({ name: "bad", server_errors: 500 })], "", NOW);
  expect(rows.map((r) => r.app.name)).toEqual(["bad", "slow", "busy", "ok"]);
  expect(attentionText(rows)).toBe("2 of 4 apps need attention");
  expect(attentionText(rows.slice(2))).toBe("2 apps, none need attention");
  expect(attentionText(rows.slice(0, 1))).toBe("1 of 1 app needs attention");
});

it("keeps the scope in links", () => {
  expect(appsHref("shop")).toBe("/project/shop/apps");
  expect(appsHref("shop", { range: "24h", env: "" }, "a b")).toBe("/project/shop/apps/a%20b?range=24h&env=all");
  expect(beforeWords({ range: "24h", from: "", to: "" })).toBe("the day before");
});

it("says how long requests have been missing only from an hour on", () => {
  const p = (min: number, requests: number) => ({ ts: ago(min), requests, client_errors: 0, server_errors: 0 });
  expect(quietFor([p(240, 5), p(210, 5), p(180, 0), p(30, 0)], 1800, NOW)).toBe("3 h");
  expect(quietFor([p(60, 5), p(30, 0)], 1800, NOW)).toBe("");
  expect(quietFor([], 1800, NOW)).toBe("");
});

it("names the SDK by its language", () => {
  const sdk = (name: string, versions: string[]) => ({ name, versions, latest_version: "", outdated_instances: 0 });
  expect(sdkText([sdk("apilens-js-sdk", ["0.4.2"])])).toBe("Node.js SDK 0.4.2");
  expect(sdkText([sdk("apilens-java-sdk", ["1.0.0", "1.1.0"]), sdk("opentelemetry", [])])).toBe("Java SDK 1.0.0, 1.1.0 · opentelemetry");
});

it("lists the endpoints with the most 5xx first", () => {
  const e = (path: string, requests: number, server_errors: number) => ({ path, requests, server_errors }) as EndpointTraffic;
  expect(worstEndpoints([e("/busy", 90, 0), e("/none", 0, 0), e("/bad", 10, 4), e("/quiet", 5, 0)]).map((x) => x.path)).toEqual(["/bad", "/busy", "/quiet"]);
});

it("lays apps out as cards until the user picks the list", () => {
  expect([undefined, "table", "cards", "list"].map(parseLayout)).toEqual(["cards", "cards", "cards", "list"]);
});

it("filters by state and SDK, from the URL and back", () => {
  const sdk = (name: string) => ({ status: "reporting" as const, last_seen_at: ago(1), environments: [], sdks: [{ name, versions: [], latest_version: "", outdated_instances: 0 }] });
  const rows = appRows([app({ name: "ok", reporting: sdk("apilenss") }), app({ name: "slow", p95_ms: 900 }), app({ name: "bad", server_errors: 500, reporting: sdk("apilenss") })], "", NOW);
  const names = (raw: Record<string, string>) => filterRows(rows, parseAppsFilter(raw)).map((r) => r.app.name);
  expect(names({})).toEqual(["bad", "slow", "ok"]);
  expect(names({ state: "degraded,failing,nope" })).toEqual(["bad", "slow"]);
  expect(names({ state: "failing,healthy", sdk: "apilenss" })).toEqual(["bad", "ok"]);
  expect(names({ sdk: "other" })).toEqual([]);
  const q = { range: "24h" as const, env: "", ...parseAppsFilter({ state: "healthy", sdk: "apilenss" }) };
  expect(appsHref("shop", q)).toBe("/project/shop/apps?range=24h&env=all&state=healthy&sdk=apilenss");
  expect(appsHref("shop", q, "ok")).toBe("/project/shop/apps/ok?range=24h&env=all");
});

it("filters by numbers and counts each facet under the other filters", () => {
  const rows = appRows([app({ name: "ok" }), app({ name: "slow", p95_ms: 900 }), app({ name: "bad", server_errors: 500 })], "", NOW);
  const q = { state: ["degraded" as const], sdk: [], metrics: [{ field: "p95" as const, op: "gt" as const, value: 500, pct: false }] };
  expect(filterRows(rows, q).map((r) => r.app.name)).toEqual(["slow"]);
  expect(appFacets(rows, q).state.filter((s) => s.count > 0).map((s) => s.label)).toEqual(["Degraded"]);
  expect(appsHref("shop", { range: "24h", env: "", ...q })).toBe("/project/shop/apps?range=24h&env=all&state=degraded&m=p95%3Agt%3A500");
});

it("a card names the state shortly and the number behind it", () => {
  const s = (kind: Parameters<typeof stateShort>[0]["kind"], label: string, reason = "") => ({ kind, tone: "warn" as const, label, reason });
  expect(stateShort(s("silent", "Silent", "last heartbeat 3 h ago"))).toBe("Silent for 3 h");
  expect(stateShort(s("stale", "Stale", "last heartbeat 20 min ago"))).toBe("Stale for 20 min");
  expect(stateShort(s("degraded", "Degraded", "5xx is 1.8%"))).toBe("Degraded");
  expect([stateNumber(s("failing", "Failing")), stateNumber(s("slow", "Degraded")), stateNumber(s("silent", "Silent"))]).toEqual(["5xx rate", "p95", null]);
});
