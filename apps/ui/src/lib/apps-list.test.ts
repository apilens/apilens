import { describe, expect, it } from "vitest";
import { appFacets, appListRow, appsHref, attentionSummary, filterAppRows, inactiveAppText, parseAppsQuery, sortAppRows } from "./apps-list";
import type { AppTraffic, ManagedApp } from "./identity";

const NOW = Date.parse("2027-01-01T10:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

const app = (o: Partial<ManagedApp> = {}): ManagedApp => ({
  id: o.slug ?? "orders-api",
  slug: "orders-api",
  name: "orders-api",
  state: "active",
  created_by: "sdk",
  created_by_key_id: null,
  created_by_key_name: null,
  created_at: ago(86400 * 30),
  first_seen_at: ago(86400 * 30),
  last_seen_at: ago(5),
  archived_at: null,
  deleted_at: null,
  restorable_until: null,
  acknowledged_at: null,
  new: false,
  is_default: false,
  merged_into: null,
  merged_into_slug: null,
  ...o,
});

const traffic = (o: Partial<AppTraffic> = {}): AppTraffic => ({
  app_id: "orders-api",
  slug: "orders-api",
  name: "orders-api",
  requests: 21_000,
  client_errors: 0,
  server_errors: 0,
  error_rate: 0,
  p50_ms: 10,
  p95_ms: 40,
  p99_ms: 90,
  requests_per_minute: 356,
  apdex: 1,
  points: [{ ts: ago(60), requests: 300, client_errors: 0, server_errors: 0 }],
  reporting: {
    status: "reporting",
    last_seen_at: ago(5),
    environments: [
      { environment: "production", status: "reporting", last_seen_at: ago(5) },
      { environment: "staging", status: "reporting", last_seen_at: ago(20) },
    ],
    sdks: [{ name: "apilenss", versions: ["0.6.1"], latest_version: "0.6.1", outdated_instances: 0 }],
    live_instances: 3,
    releases: [{ environment: "production", release: "1.9.0", live_instances: 3 }],
  },
  ingest_today: { accepted: 1000, rejected: 0, sdk_dropped: 0, drop_reason: "" },
  ...o,
});

describe("appListRow", () => {
  it("describes a healthy app in plain words", () => {
    const r = appListRow(app(), traffic(), NOW);
    expect(r).toMatchObject({
      status: "reporting",
      statusText: "Reporting",
      tone: "default",
      environments: ["production", "staging"],
      version: "v1.9.0",
      instances: "3",
      sdk: "Python 0.6.1",
      sdks: ["Python"],
      lastSeen: "just now",
      rpm: "356",
    });
  });

  it("says since when an app stopped reporting, in red", () => {
    const t = traffic();
    t.reporting = { ...t.reporting!, status: "silent", last_seen_at: "2027-01-01T09:12:00Z", live_instances: 0, releases: [] };
    const r = appListRow(app(), t, NOW, "UTC");
    expect(r.status).toBe("not_reporting");
    expect(r.statusText).toBe("Not reporting since 09:12");
    expect(r.tone).toBe("danger");
    expect(r.instances).toBe("0");
    expect(r.version).toBe("—");
  });

  it("puts refused records before SDK drops, and names the drop reason", () => {
    expect(appListRow(app(), traffic({ ingest_today: { accepted: 5, rejected: 1200, sdk_dropped: 40, drop_reason: "queue_full" } }), NOW).statusText).toBe(
      "Rejecting data · 1.2k refused today",
    );
    const dropping = appListRow(app(), traffic({ ingest_today: { accepted: 5, rejected: 0, sdk_dropped: 340, drop_reason: "queue_full" } }), NOW);
    expect(dropping).toMatchObject({ status: "dropping", statusText: "Dropping data · queue full", tone: "warning" });
  });

  it("marks new apps, old SDKs, version skew and apps still waiting", () => {
    expect(appListRow(app({ new: true, first_seen_at: ago(20 * 60) }), traffic(), NOW)).toMatchObject({ status: "new", statusText: "New · first data 20 min ago", isNew: true });
    const t = traffic();
    t.reporting = {
      ...t.reporting!,
      sdks: [{ name: "apilenss", versions: ["0.4.0", "0.6.1"], latest_version: "0.6.1", outdated_instances: 2 }],
      releases: [
        { environment: "production", release: "1.4.1", live_instances: 1 },
        { environment: "production", release: "1.4.2", live_instances: 4 },
      ],
    };
    expect(appListRow(app(), t, NOW)).toMatchObject({ status: "old_sdk", statusText: "SDK 0.4.0 is old · latest 0.6.1", version: "2 versions", sdk: "Python 0.4.0, 0.6.1" });
    const waiting = appListRow(app({ created_by: "dashboard", first_seen_at: null, last_seen_at: null }), undefined, NOW);
    expect(waiting).toMatchObject({ status: "waiting", statusText: "Waiting for first data", tone: "muted", rpm: "—", lastSeen: "—", instances: "—" });
  });
});

describe("the list", () => {
  const rows = sortAppRows([
    appListRow(app({ id: "a", slug: "orders-api" }), traffic(), NOW),
    appListRow(app({ id: "b", slug: "notifications", name: "notifications", created_by: "dashboard", first_seen_at: null, last_seen_at: null }), undefined, NOW),
    appListRow(app({ id: "c", slug: "billing" , name: "billing"}), traffic({ reporting: { ...traffic().reporting!, status: "silent", last_seen_at: ago(3 * 3600) } }), NOW),
    appListRow(app({ id: "d", slug: "search", name: "search" }), traffic({ ingest_today: { accepted: 1, rejected: 0, sdk_dropped: 9, drop_reason: "retries_exhausted" }, reporting: { ...traffic().reporting!, sdks: [{ name: "apilens-js-sdk", versions: ["0.5.2"], latest_version: "0.5.2", outdated_instances: 0 }] } }), NOW),
  ]);

  it("sorts what needs someone first", () => {
    expect(rows.map((r) => r.slug)).toEqual(["billing", "search", "orders-api", "notifications"]);
    expect(attentionSummary(rows)).toBe("4 apps · 1 not reporting · 1 dropping data");
  });

  it("filters by status, SDK, environment and name, and counts each facet under the others", () => {
    const q = parseAppsQuery({ status: "dropping,not_reporting,bogus", sdk: "Node.js" });
    expect(q.status).toEqual(["dropping", "not_reporting"]);
    expect(filterAppRows(rows, q).map((r) => r.slug)).toEqual(["search"]);
    expect(filterAppRows(rows, parseAppsQuery({ q: "BILL" })).map((r) => r.slug)).toEqual(["billing"]);
    // Apps that never reported stay listed under an environment.
    expect(filterAppRows(rows, parseAppsQuery({ env: "qa" })).map((r) => r.slug)).toEqual(["notifications"]);
    const f = appFacets(rows, parseAppsQuery({ sdk: "Node.js" }));
    expect(f.status.dropping).toBe(1);
    expect(f.status.reporting).toBe(0);
    expect(f.sdk).toEqual([
      ["Python", 2],
      ["Node.js", 1],
    ]);
    expect(f.env[0]).toEqual(["production", 1]);
  });

  it("keeps the filters in the URL", () => {
    expect(appsHref("store", { env: "production", status: ["new"], sdk: ["Java"], q: "api", archived: true })).toBe(
      "/project/store/apps?env=production&status=new&sdk=Java&q=api&archived=1",
    );
    expect(appsHref("store")).toBe("/project/store/apps");
  });
});

describe("inactiveAppText", () => {
  it("says what happened to an app that left the list", () => {
    expect(inactiveAppText(app({ state: "archived", archived_at: "2026-12-12T08:00:00Z" }))).toBe("Archived Dec 12");
    expect(inactiveAppText(app({ state: "merged", merged_into_slug: "orders-api" }))).toBe("Merged into orders-api");
    expect(inactiveAppText(app({ state: "deleted", deleted_at: "2026-12-21T08:00:00Z", restorable_until: "2027-01-20T08:00:00Z" }))).toBe(
      "Deleted Dec 21 · can be restored until Jan 20",
    );
  });
});
