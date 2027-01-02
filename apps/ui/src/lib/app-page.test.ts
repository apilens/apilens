import { describe, expect, it } from "vitest";
import { appHeader, appHref, runningNow } from "./app-page";
import type { AppEnvironmentReport, AppInstance, AppTraffic, ManagedApp } from "./identity";

const NOW = Date.parse("2027-01-02T10:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

const app = (o: Partial<ManagedApp> = {}): ManagedApp => ({
  id: "a1",
  slug: "orders-api",
  name: "orders-api",
  state: "active",
  created_by: "sdk",
  created_by_key_id: null,
  created_by_key_name: null,
  created_at: "2026-11-22T08:00:00Z",
  first_seen_at: "2026-11-22T08:00:00Z",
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

const report = (o: Partial<AppEnvironmentReport> = {}): AppEnvironmentReport => ({
  environment: "production",
  framework: "fastapi",
  framework_version: "0.115.0",
  runtime_version: "3.12.4",
  sdk_version: "0.6.1",
  config: {},
  received_at: ago(3600),
  ...o,
});

const traffic: AppTraffic = {
  app_id: "a1",
  slug: "orders-api",
  name: "orders-api",
  requests: 100,
  client_errors: 0,
  server_errors: 0,
  error_rate: 0,
  p50_ms: 1,
  p95_ms: 2,
  p99_ms: 3,
  requests_per_minute: 12,
  apdex: 1,
  points: [],
  reporting: {
    status: "reporting",
    last_seen_at: ago(5),
    environments: [{ environment: "production", status: "reporting", last_seen_at: ago(5) }],
    sdks: [{ name: "apilenss", versions: ["0.6.1"], latest_version: "0.6.1", outdated_instances: 0 }],
    live_instances: 2,
    releases: [],
  },
};

describe("appHeader", () => {
  it("says the framework, runtime and first data in plain words, from the newest report", () => {
    const h = appHeader(app(), traffic, [report({ received_at: ago(86400), framework_version: "0.110.0" }), report()], NOW);
    expect(h).toMatchObject({ statusText: "Reporting", sdk: "Python 0.6.1", framework: "FastAPI 0.115.0", runtime: "Python 3.12.4", environments: ["production"], firstData: "Nov 22, 2026" });
  });

  it("shows the time for data that started today, and — without reports", () => {
    const h = appHeader(app({ first_seen_at: "2027-01-02T09:40:00Z", new: true }), traffic, null, NOW, "UTC");
    expect(h).toMatchObject({ firstData: "Today 09:40", framework: "—", runtime: "—", status: "new", isNew: true });
  });

  it("keeps an unknown framework's name and a runtime that already names its language", () => {
    const h = appHeader(app(), traffic, [report({ framework: "tornado", framework_version: "6.4", runtime_version: "Python 3.11.2" })], NOW);
    expect(h.framework).toBe("Tornado 6.4");
    expect(h.runtime).toBe("Python 3.11.2");
  });

  it("takes the runtime's language from the SDK when the framework doesn't say it", () => {
    const h = appHeader(app(), traffic, [report({ framework: "celery", framework_version: "5.4.0" })], NOW);
    expect(h).toMatchObject({ framework: "Celery 5.4.0", runtime: "Python 3.12.4" });
  });
});

it("links an app's page by its slug, and an app named new beside Connect an app", () => {
  expect(appHref("store", "orders-api")).toBe("/project/store/apps/orders-api");
  expect(appHref("store", "new")).toBe("/project/store/apps/new/app");
});

describe("runningNow", () => {
  const inst = (o: Partial<AppInstance>): AppInstance => ({
    instance_id: "i",
    environment: "production",
    sdk_name: "apilenss",
    sdk_version: "0.6.1",
    sdk_latest_version: "0.6.1",
    sdk_outdated: false,
    runtime: "python 3.12.4",
    release: "1.4.2",
    commit: "c0ffee1234",
    first_seen_at: "2027-01-02T09:31:00Z",
    last_seen_at: ago(10),
    status: "reporting",
    ...o,
  });

  it("groups live instances by version per environment, most instances first, and marks two at once", () => {
    const envs = runningNow(
      {
        environments: [
          { environment: "staging", status: "reporting", last_seen_at: ago(5), live_instances: 1 },
          { environment: "production", status: "reporting", last_seen_at: ago(5), live_instances: 5 },
        ],
        instances: [
          inst({ instance_id: "a" }),
          inst({ instance_id: "b", first_seen_at: "2027-01-02T08:00:00Z" }),
          inst({ instance_id: "c", release: "1.4.1", commit: "b4d5e6f000", first_seen_at: "2026-12-29T17:40:00Z" }),
          inst({ instance_id: "d", status: "silent" }),
          inst({ instance_id: "e", ended_at: ago(60) }),
          inst({ instance_id: "s", environment: "staging", release: "" }),
        ],
      },
      NOW,
    );
    expect(envs.map((e) => e.environment)).toEqual(["production", "staging"]);
    expect(envs[0]).toMatchObject({ note: "2 versions running", tone: "warning", live: 5 });
    expect(envs[0].versions).toEqual([
      { version: "v1.4.2", commit: "c0ffee1", instances: 2, since: "Today 08:00" },
      { version: "v1.4.1", commit: "b4d5e6f", instances: 1, since: "Dec 29, 17:40" },
    ]);
    expect(envs[1]).toMatchObject({ note: "Reporting", tone: "default", versions: [{ version: "", instances: 1 }] });
  });

  it("says since when an environment stopped reporting, and lists nothing running there", () => {
    const [env] = runningNow(
      { environments: [{ environment: "production", status: "silent", last_seen_at: "2027-01-02T09:12:00Z", live_instances: 0 }], instances: [inst({ status: "silent" })] },
      NOW,
    );
    expect(env).toMatchObject({ note: "Not reporting since 09:12", tone: "danger", live: 0, versions: [] });
  });
});
