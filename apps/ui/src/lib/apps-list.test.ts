import { describe, expect, it } from "vitest";
import {
  appRow,
  appsListHref,
  parseAppsQuery,
  pointChange,
  relativeChange,
  searchApps,
  sortApps,
  sortHref,
} from "./apps-list";
import type { AppTraffic } from "./identity";
function app(slug: string, over: Partial<AppTraffic> = {}): AppTraffic {
  return {
    app_id: `id-${slug}`,
    slug,
    name: slug[0].toUpperCase() + slug.slice(1),
    requests: 100,
    client_errors: 0,
    server_errors: 0,
    error_rate: 0,
    p50_ms: 10,
    p95_ms: 50,
    p99_ms: 90,
    requests_per_minute: 1,
    apdex: 0.9,
    points: [],
    reporting: { status: "reporting", last_seen_at: "2026-11-23T10:00:00Z", environments: [], sdks: [] },
    ...over,
  };
}

describe("appRow with Incidents", () => {
  it("raises health with the app's open Incident when the section is released", () => {
    const a = app("down", { open_incident_severity: "high" });
    expect(appRow(a)).toMatchObject({ health: "failing", incidentSet: true });
    expect(appRow(app("slow", { open_incident_severity: "low" }))).toMatchObject({ health: "degraded", incidentSet: true });
  });
  it("reads the 5xx share alone with the section switched off or without an Incident", () => {
    expect(appRow(app("down", { open_incident_severity: "critical" }), false)).toMatchObject({ health: "healthy", incidentSet: false });
    expect(appRow(app("calm"))).toMatchObject({ health: "healthy", incidentSet: false });
  });
});

describe("parseAppsQuery", () => {
  it("defaults to 24h, all environments, worst first, as a table", () => {
    expect(parseAppsQuery({})).toEqual({ range: "24h", env: "", q: "", sort: "attention", dir: "asc", view: "table" });
  });
  it("reads every key and refuses unknown values", () => {
    expect(parseAppsQuery({ range: "7d", env: "staging", q: " pay ", sort: "p95", dir: "asc", view: "cards" })).toEqual({
      range: "7d",
      env: "staging",
      q: "pay",
      sort: "p95",
      dir: "asc",
      view: "cards",
    });
    expect(parseAppsQuery({ range: "2d", sort: "nope", dir: "up", view: "grid" })).toMatchObject({ range: "24h", sort: "attention", dir: "asc", view: "table" });
    expect(parseAppsQuery({ sort: "requests" }).dir).toBe("desc");
  });
});

describe("appsListHref", () => {
  const q = parseAppsQuery({});
  it("leaves defaults out", () => {
    expect(appsListHref("shop", q)).toBe("/project/shop/apps");
    expect(appsListHref("shop", q, { range: "1h", env: "prod", view: "cards" })).toBe("/project/shop/apps?range=1h&env=prod&view=cards");
  });
  it("keeps the page size", () => {
    expect(appsListHref("shop", q, { q: "pay" }, 48)).toBe("/project/shop/apps?q=pay&per=48");
  });
  it("flips the direction of the sorted column, else picks its first one", () => {
    expect(sortHref("shop", q, "requests")).toBe("/project/shop/apps?sort=requests");
    expect(sortHref("shop", { ...q, sort: "requests", dir: "desc" }, "requests")).toBe("/project/shop/apps?sort=requests&dir=asc");
    expect(sortHref("shop", { ...q, sort: "requests", dir: "desc" }, "name")).toBe("/project/shop/apps?sort=name");
  });
});

describe("sortApps", () => {
  const rows = [
    appRow(app("calm", { requests: 500 })),
    appRow(app("broken", { requests: 100, server_errors: 10, error_rate: 0.1 })),
    appRow(app("quiet", { requests: 0, apdex: null, reporting: { status: "silent", last_seen_at: null, environments: [], sdks: [] } })),
    appRow(app("busy", { requests: 900, p95_ms: 400 })),
  ];
  const slugs = (r: ReturnType<typeof sortApps>) => r.map((x) => x.app.slug);

  it("puts failing, then not reporting, then the busiest first", () => {
    expect(slugs(sortApps(rows, "attention", "asc"))).toEqual(["broken", "quiet", "busy", "calm"]);
  });
  it("sorts by a metric either way, apps without requests last", () => {
    expect(slugs(sortApps(rows, "p95", "desc"))).toEqual(["busy", "broken", "calm", "quiet"]);
    expect(slugs(sortApps(rows, "p95", "asc"))).toEqual(["broken", "calm", "busy", "quiet"]);
    expect(slugs(sortApps(rows, "requests", "desc"))).toEqual(["busy", "calm", "broken", "quiet"]);
  });
  it("sorts by name", () => {
    expect(slugs(sortApps(rows, "name", "asc"))).toEqual(["broken", "busy", "calm", "quiet"]);
  });
  it("searches names and slugs", () => {
    expect(slugs(searchApps(rows, "bu"))).toEqual(["busy"]);
    expect(searchApps(rows, "")).toHaveLength(4);
  });
});

describe("changes", () => {
  it("compares with the window before", () => {
    expect(relativeChange(120, 100, true)).toEqual({ dir: "up", text: "20%", bad: true });
    expect(relativeChange(50, 100, true)).toEqual({ dir: "down", text: "50%", bad: false });
    expect(relativeChange(120, 100, null)).toEqual({ dir: "up", text: "20%", bad: false });
    expect(relativeChange(2400, 100, null)?.text).toBe("23×");
  });
  it("hides noise and missing baselines", () => {
    expect(relativeChange(102, 100, true)).toBeNull();
    expect(relativeChange(10, undefined, true)).toBeNull();
    expect(relativeChange(10, 0, true)).toBeNull();
    expect(pointChange(0.02, 0.0201)).toBeNull();
  });
  it("gives rates in points", () => {
    expect(pointChange(0.035, 0.01)).toEqual({ dir: "up", text: "2.5 pts", bad: true });
    expect(pointChange(0.01, 0.035)).toEqual({ dir: "down", text: "2.5 pts", bad: false });
  });
});
