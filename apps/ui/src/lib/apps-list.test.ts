import { describe, expect, it } from "vitest";
import { appListRow, appStack, appsHref, attentionFor, finishSetupHref, groupOf, guideFor, inactiveAppText, listSummary, parseAppsQuery, refusedOf, sortAppRows, typoOf } from "./apps-list";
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
      instances: "3 running",
      sdk: "Python 0.6.1",
      sdks: ["Python"],
      lastSeen: "just now",
      rpm: "356",
    });
  });

  it("says since when an app stopped reporting, in red", () => {
    const t = traffic({ points: [] });
    t.reporting = { ...t.reporting!, status: "silent", last_seen_at: "2027-01-01T09:12:00Z", live_instances: 0, releases: [] };
    const r = appListRow(app(), t, NOW, "UTC");
    expect(r.status).toBe("not_reporting");
    expect(r.statusText).toBe("Not reporting since 09:12");
    expect(r.tone).toBe("danger");
    expect(r.instances).toBe("0 running");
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
    appListRow(app({ id: "c", slug: "billing", name: "billing" }), traffic({ points: [], reporting: { ...traffic().reporting!, status: "silent", last_seen_at: ago(3 * 3600) } }), NOW),
    appListRow(app({ id: "d", slug: "search", name: "search" }), traffic({ ingest_today: { accepted: 1, rejected: 0, sdk_dropped: 9, drop_reason: "retries_exhausted" } }), NOW),
  ]);

  it("sorts what needs someone first and puts each app in its group", () => {
    expect(rows.map((r) => r.slug)).toEqual(["billing", "search", "orders-api", "notifications"]);
    expect(rows.map(groupOf)).toEqual(["attention", "attention", "fine", "waiting"]);
    expect(listSummary(rows, "store")).toBe("4 apps in store · 2 need attention");
    expect(listSummary(rows.filter((r) => groupOf(r) !== "attention"), "store")).toBe("2 apps in store · all reporting, no data lost today");
  });

  it("claims all is well only when it was read", () => {
    const unread = appListRow(app(), undefined, NOW);
    expect(unread.known).toBe(false);
    expect(listSummary([unread], "store")).toBe("1 app in store");
    expect(listSummary([appListRow(app(), traffic({ ingest_today: undefined }), NOW)], "store")).toBe("1 app in store · all reporting");
  });

  it("keeps the environment and the archived section in the URL", () => {
    expect(parseAppsQuery({ env: "production", archived: "1" })).toEqual({ env: "production", archived: true });
    expect(appsHref("store", { env: "production", archived: true })).toBe("/project/store/apps?env=production&archived=1");
    expect(appsHref("store")).toBe("/project/store/apps");
  });
});

describe("attentionFor", () => {
  const links = { app: "/project/store/apps/x", sdkSetup: "/project/store/settings/sdk", stats: "/project/store/settings/stats", docs: "https://docs.apilens.ai" };

  it("says what is wrong, why, and the one action that fixes it", () => {
    const t = traffic({ points: [] });
    t.reporting = { ...t.reporting!, status: "silent", last_seen_at: "2027-01-01T09:12:00Z", live_instances: 0 };
    expect(attentionFor(appListRow(app(), t, NOW), links, [], NOW)).toEqual({
      problem: "Stopped reporting at 09:12",
      detail: "No heartbeat or request from production and staging since then. The process may be down, or its ingest key was changed.",
      action: { label: "Check setup", href: "/project/store/settings/sdk" },
    });
    const rejecting = attentionFor(appListRow(app(), traffic({ ingest_today: { accepted: 1, rejected: 1240, sdk_dropped: 0, drop_reason: "" } }), NOW), links, [], NOW);
    expect(rejecting).toMatchObject({ problem: "Refusing data", action: { label: "See usage", href: "/project/store/settings/stats" } });
    expect(rejecting?.detail).toMatch(/^1,240 records were refused today/);
    const dropping = attentionFor(appListRow(app(), traffic({ ingest_today: { accepted: 1, rejected: 0, sdk_dropped: 340, drop_reason: "queue_full" } }), NOW), links, [], NOW);
    expect(dropping).toMatchObject({ problem: "Dropping data", action: { label: "How to fix", external: true } });
    expect(dropping?.detail).toBe("The SDK dropped 340 records today, most because its send queue was full. Raise the queue size or lower the sample rate.");
    expect(dropping?.action.href).toBe("https://docs.apilens.ai/sdk-reference/delivery#queue-limits-and-the-memory-math");
  });

  it("suggests the app a new name is probably a typo of", () => {
    const r = appListRow(app({ slug: "order-api", new: true, first_seen_at: ago(20 * 60), created_by_key_name: "ci-staging" }), traffic(), NOW);
    expect(attentionFor(r, links, ["order-api", "orders-api", "billing"], NOW)).toEqual({
      problem: "New app",
      detail: "An SDK created it 20 min ago with the key ci-staging. It looks like a typo of orders-api: archive it if so, or keep it.",
      action: { label: "Review", href: "/project/store/apps/x" },
    });
    expect(typoOf("inventory", ["orders-api", "billing"])).toBeNull();
  });

  it("counts instances on an old SDK", () => {
    const t = traffic();
    t.reporting = { ...t.reporting!, sdks: [{ name: "apilenss", versions: ["0.4.0", "0.6.1"], latest_version: "0.6.1", outdated_instances: 2 }], live_instances: 5 };
    expect(attentionFor(appListRow(app(), t, NOW), links, [], NOW)).toMatchObject({
      problem: "Old SDK on 2 of 5 running instances",
      detail: "Python SDK 0.4.0 is running; 0.6.1 is the latest. Update with pip install -U apilenss.",
      action: { label: "Setup guide", href: "https://docs.apilens.ai/setup-guides/fastapi" },
    });
    expect(attentionFor(appListRow(app(), t, NOW), { ...links, guide: "/setup-guides/django" }, [], NOW)?.action.href).toBe("https://docs.apilens.ai/setup-guides/django");
  });

  it("names why records were refused, and sends the fix to setup or usage", () => {
    const refused = (by: Record<string, number>) => {
      const rows = Object.entries(by).map(([reason, records]) => ({ reason, records }));
      const total = rows.reduce((n, r) => n + r.records, 0);
      const filtered = rows.filter((r) => r.reason.startsWith("filtered_")).reduce((n, r) => n + r.records, 0);
      return attentionFor(appListRow(app(), traffic({ ingest_today: { accepted: 1, rejected: total, filtered, rejected_by_reason: rows, sdk_dropped: 0, drop_reason: "" } }), NOW), links, [], NOW);
    };
    const quota = refused({ records_per_minute: 20, filtered_health_checks: 900 });
    expect(quota?.detail).toBe("20 records were refused today: the app hit the project's records-per-minute limit. The SDK retries refused batches, so some may still arrive, and each retry counts again.");
    expect(quota?.action.label).toBe("See usage");
    expect(refused({ app_not_allowed: 7 })).toMatchObject({ detail: "7 records were refused today: the key is limited to other apps.", action: { label: "Check setup" } });
    expect(refused({ environment_not_allowed: 3 })?.detail).toBe("3 records were refused today: the ingest key isn't allowed to send from that environment.");
  });

  it("flags an environment that stopped while others still report", () => {
    const t = traffic();
    t.reporting = { ...t.reporting!, environments: [{ environment: "production", status: "silent", last_seen_at: "2027-01-01T09:12:00Z" }, { environment: "staging", status: "reporting", last_seen_at: ago(5) }] };
    const r = appListRow(app(), t, NOW, "UTC");
    expect(r).toMatchObject({ status: "not_reporting", statusText: "Not reporting in production since 09:12", silentEnvironments: ["production"] });
    expect(attentionFor(r, links, [], NOW)?.problem).toBe("Stopped reporting in production");
  });

  it("doesn't call an app silent while its requests still arrive after the last heartbeat", () => {
    const t = traffic({ points: [{ ts: ago(60), requests: 40, client_errors: 0, server_errors: 0 }] });
    t.reporting = { ...t.reporting!, status: "silent", last_seen_at: ago(3600) };
    expect(appListRow(app(), t, NOW).status).toBe("reporting");
  });

  it("doesn't raise a few drops at shutdown", () => {
    expect(appListRow(app(), traffic({ ingest_today: { accepted: 1, rejected: 0, sdk_dropped: 12, drop_reason: "shutdown" } }), NOW).status).toBe("reporting");
    const many = attentionFor(appListRow(app(), traffic({ ingest_today: { accepted: 1, rejected: 0, sdk_dropped: 500, drop_reason: "shutdown" } }), NOW), links, [], NOW);
    expect(many?.action.href).toBe("https://docs.apilens.ai/sdk-reference/delivery#shutdown");
  });

  it("has nothing to say about an app running fine", () => {
    expect(attentionFor(appListRow(app(), traffic(), NOW), links, [], NOW)).toBeNull();
  });
});

describe("appStack", () => {
  it("names the framework and SDK and picks the logo, the language's when the framework has none", () => {
    const r = appListRow(app(), traffic(), NOW);
    const rep = (framework: string) => [{ environment: "production", framework, framework_version: "1", runtime_version: "3.12", sdk_version: "0.6.1", config: {}, received_at: ago(60) }];
    expect(appStack(r, rep("fastapi"))).toEqual({ text: "FastAPI · Python SDK 0.6.1", logo: "fastapi" });
    expect(appStack(r, rep("celery"))).toEqual({ text: "Celery · Python SDK 0.6.1", logo: "python" });
    expect(appStack(r, null)).toEqual({ text: "Python SDK 0.6.1", logo: "python" });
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

describe("refusedOf", () => {
  it("leaves out what the inbound filters dropped and our own storage faults", () => {
    expect(refusedOf({ accepted: 1, rejected: 130, filtered: 100, rejected_by_reason: [{ reason: "filtered_bots", records: 100 }, { reason: "storage_unavailable", records: 10 }, { reason: "invalid", records: 20 }], sdk_dropped: 0, drop_reason: "" })).toEqual({ records: 20, reason: "invalid" });
    expect(refusedOf({ accepted: 1, rejected: 30, filtered: 30, rejected_by_reason: [], sdk_dropped: 0, drop_reason: "" })).toEqual({ records: 0, reason: "" });
    expect(refusedOf({ accepted: 1, rejected: 30, sdk_dropped: 0, drop_reason: "" })).toEqual({ records: 30, reason: "" });
  });
});

describe("links", () => {
  it("opens the wizard on an app's name, and the framework's docs guide", () => {
    expect(finishSetupHref("/project/store/connect", { slug: "orders-api", isDefault: false })).toBe("/project/store/connect?step=framework&app=orders-api");
    expect(finishSetupHref("/project/store/connect", { slug: "default", isDefault: true })).toBe("/project/store/connect");
    expect(guideFor("fastapi")).toBe("/setup-guides/fastapi");
    expect(guideFor("spring")).toBe("/setup-guides/spring-mvc");
    expect(guideFor("celery")).toBeUndefined();
  });
});
