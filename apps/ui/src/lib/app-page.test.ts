import { describe, expect, it } from "vitest";
import { appHeader, appHref, instanceRows, runningNow } from "./app-page";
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

it("links an app's page by its slug", () => {
  expect(appHref("store", "orders-api")).toBe("/project/store/apps/orders-api");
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

describe("instanceRows", () => {
  const base = (o: Partial<AppInstance>): AppInstance => ({
    instance_id: "i1",
    environment: "production",
    sdk_name: "apilenss",
    sdk_version: "0.6.1",
    sdk_latest_version: "0.6.1",
    sdk_outdated: false,
    runtime: "python 3.12.4",
    release: "1.9.0",
    commit: "a1b2c3d4e5",
    first_seen_at: "2026-12-31T06:12:00Z",
    last_seen_at: ago(8),
    status: "reporting",
    pod_name: "orders-api-x2k4p",
    platform: "k8s",
    namespace: "shop",
    process_start_time: "2026-12-31T06:12:00Z",
    pid: 1,
    resources: { limit_source: "cgroup", cpu_pct: 38, cpu_cores: 0.76, cpu_limit_cores: 2, mem_working_set: 412 * 1024 * 1024, mem_rss: null, mem_pss: null, mem_limit: 1024 * 1024 * 1024, mem_pct: 40.2, throttled_ratio: 0.004, runtime: { event_loop_p99: 12 } },
    ...o,
  } as AppInstance);

  it("says each live instance in words, worst first, and colours only what is wrong", () => {
    const { live, ended } = instanceRows(
      {
        instances: [
          base({}),
          base({ instance_id: "i2", pod_name: "orders-api-m8q1z", process_start_time: ago(41 * 60), resources: { ...base({}).resources!, mem_working_set: 980 * 1024 * 1024, mem_pct: 95.7 } }),
          base({ instance_id: "i3", pod_name: "orders-api-p3r7t", resources: { ...base({}).resources!, cpu_pct: 94 } }),
        ],
      },
      [
        { kind: "oom_kill", at: ago(3600), environment: "production", instance_id: "i2", container_id: "", pod_name: "orders-api-m8q1z", details: null },
        { kind: "oom", at: ago(1800), environment: "production", instance_id: "i2", container_id: "", pod_name: "orders-api-m8q1z", details: null },
      ],
      NOW,
    );
    expect(ended).toEqual([]);
    expect(live.map((r) => [r.name, r.tone])).toEqual([
      ["orders-api-m8q1z", "danger"],
      ["orders-api-p3r7t", "warning"],
      ["orders-api-x2k4p", "default"],
    ]);
    expect(live[0]).toMatchObject({ started: "41 min ago", restarts: "2 OOM kills", memory: "980 MB of 1 GB", memTone: "danger", restartsBad: true });
    expect(live[1]).toMatchObject({ cpu: "94%", cpuHot: true });
    expect(live[2]).toMatchObject({ sub: "production · v1.9.0 · Python SDK 0.6.1", started: "2 d 3 h ago", restarts: "0", cpu: "38%", memory: "412 MB of 1 GB", lastSeen: "just now" });
    const panel = Object.fromEntries(live[2].details.flatMap((g) => g.rows));
    expect(panel).toMatchObject({ CPU: "38% of 2 cores", Memory: "412 MB of 1 GB (40%)", Platform: "Kubernetes", Namespace: "shop", Version: "v1.9.0 · a1b2c3d", PID: "1", Restarts: "None" });
    expect(panel.Node).toBeUndefined();
  });

  it("lists instances that stopped in the last day with how they ended, and drops older ones", () => {
    const { live, ended } = instanceRows(
      {
        instances: [
          base({ instance_id: "e1", status: "silent", ended_at: "2027-01-02T09:02:00Z", ended_reason: "oom", process_start_time: "2027-01-02T05:50:00Z" }),
          base({ instance_id: "e2", status: "silent", ended_at: "2026-12-30T09:00:00Z", ended_reason: "graceful" }),
        ],
      },
      [],
      NOW,
    );
    expect(live).toEqual([]);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ tone: "ended", started: "Ran 3 h 12 min", restarts: "OOM killed 09:02", cpu: "—", memory: "—", lastSeen: "09:02", restartsBad: true });
  });
});
