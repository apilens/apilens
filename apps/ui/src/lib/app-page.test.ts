import { describe, expect, it } from "vitest";
import { appHeader, appHref, appPageBody } from "./app-page";
import type { AppEnvironmentReport, AppInstance, AppStatus, AppTraffic, InstanceEvent, ManagedApp } from "./identity";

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

describe("appPageBody", () => {
  const MB = 1024 * 1024;
  const links = { app: "/project/store/apps/orders-api", sdkSetup: "/s/sdk", stats: "/s/stats", docs: "https://docs.apilens.ai", capture: "/s/capture?app=orders-api" };
  const res = (o: Partial<NonNullable<AppInstance["resources"]>> = {}): NonNullable<AppInstance["resources"]> => ({
    limit_source: "cgroup_v2",
    cpu_pct: 38,
    cpu_cores: 0.76,
    cpu_limit_cores: 2,
    mem_working_set: 412 * MB,
    mem_rss: null,
    mem_pss: null,
    mem_limit: 1024 * MB,
    mem_pct: 40.2,
    throttled_ratio: 0,
    runtime: null,
    ...o,
  });
  const inst = (o: Partial<AppInstance>): AppInstance =>
    ({
      instance_id: "i1",
      environment: "production",
      sdk_name: "apilenss",
      sdk_version: "0.6.1",
      sdk_latest_version: "0.6.1",
      sdk_outdated: false,
      runtime: "python 3.12.4",
      release: "1.9.0",
      commit: "c0ffee1234",
      first_seen_at: "2026-12-31T06:00:00Z",
      last_seen_at: ago(8),
      status: "reporting",
      process_start_time: "2026-12-31T06:00:00Z",
      platform: "k8s",
      pid: 1,
      resources: res(),
      ...o,
    }) as AppInstance;
  const ev = (o: Partial<InstanceEvent>): InstanceEvent => ({ kind: "oom_kill", at: ago(3600), environment: "production", instance_id: "", container_id: "", pod_name: "", details: null, ...o });
  const body = (instances: AppInstance[], events: InstanceEvent[] = [], envs: AppStatus["environments"] = [{ environment: "production", status: "reporting", last_seen_at: ago(5), live_instances: instances.length }]) =>
    appPageBody(app(), appHeader(app(), traffic, [report()], NOW), { environments: envs, instances }, events, links, NOW, "UTC");

  it("puts memory at its limit and hot CPU first, one row per container with its workers, and an OOM counted once", () => {
    const pod = (name: string, uid: string, o: Partial<AppInstance> = {}) => [1, 2, 3, 4].map((w) => inst({ instance_id: `${name}-${w}`, pod_name: name, pod_uid: uid, container_id: `containerd://c-${uid}`, node_name: "gke-a8c2", pid: w, ...o }));
    const b = body(
      [
        ...pod("api-m8q1z", "u1", { process_start_time: ago(41 * 60), resources: res({ mem_working_set: 980 * MB, mem_pct: 95.7, cpu_pct: 52 }) }),
        ...pod("api-p3r7t", "u2", { resources: res({ cpu_pct: 94, cpu_cores: 1.88, throttled_ratio: 0.18 }) }),
        ...pod("api-x2k4p", "u3"),
      ],
      // The same kill seen as the cgroup's oom_kill and as the instance's end, and a second kill.
      [ev({ pod_name: "api-m8q1z", container_id: "containerd://c-u1", at: ago(7200) }), ev({ kind: "oom", pod_name: "api-m8q1z", container_id: "containerd://c-u1", at: ago(7170) }), ev({ pod_name: "api-m8q1z", container_id: "containerd://c-u1", at: ago(1800) })],
    );
    expect(b.headline).toEqual({ text: "2 things need you", tone: "danger" });
    expect(b.issues.map((i) => [i.problem, i.tone])).toEqual([
      ["Memory at 96% on api-m8q1z", "danger"],
      ["CPU at 94% on api-p3r7t", "warning"],
    ]);
    expect(b.issues[0].detail).toBe("980 MB of its 1 GB memory limit. At the limit the kernel stops it, and that happened twice today.");
    expect(b.issues[1].detail).toBe("Using 1.9 of its 2-core limit and held back 18% of the time, so its requests wait for CPU.");
    const [env] = b.environments;
    expect(env).toMatchObject({ environment: "production", version: "v1.9.0", commit: "c0ffee1", count: "3 instances", footnote: null });
    expect(env.rows.map((r) => r.name)).toEqual(["api-m8q1z", "api-p3r7t", "api-x2k4p"]);
    expect(env.rows[0]).toMatchObject({ flag: "2 OOM kills today", sub: "Started 41 min ago · 4 workers · node gke-a8c2", memory: { value: "980 MB of 1 GB", level: 10, tone: "danger" } });
    expect(env.rows[2]).toMatchObject({ flag: "", cpu: { value: "38%", level: 4 }, memory: { value: "412 MB of 1 GB", level: 4, tone: "default" } });
    expect(Object.fromEntries(env.rows[0].details.flatMap((g) => g.rows)).Container).toBe("c-u1");
  });

  it("shows memory without a meter outside containers, says why, and never flags restarts there", () => {
    const b = body([inst({ platform: "vm", hostname: "api-vm-1", pid: 2841, resources: res({ cpu_limit_cores: null, mem_working_set: null, mem_rss: 612 * MB, mem_limit: null, mem_pct: null, cpu_pct: 14 }) })]);
    const [env] = b.environments;
    expect(env.rows[0]).toMatchObject({ name: "api-vm-1", flag: "", sub: "Started 2 d 4 h ago · VM · pid 2841", memory: { value: "612 MB", level: null } });
    expect(env.footnote?.text).toMatch(/^These instances run outside containers/);
    expect(b.headline).toEqual({ text: "Healthy", tone: "default" });
    const panel = Object.fromEntries(env.rows[0].details.flatMap((g) => g.rows));
    expect(panel.Restarts).toBe("Not detected outside containers");
    expect(panel.Memory).toBe("612 MB · the process's own use");
  });

  it("says CPU without a limit isn't held back", () => {
    const b = body([inst({ container_id: "c1", resources: res({ cpu_pct: 95, cpu_cores: 7.6, cpu_limit_cores: null, mem_limit: null, mem_pct: null }) })]);
    expect(b.issues[0]).toMatchObject({ problem: "CPU at 95% on i1", detail: "Using 7.6 cores, most of what it can use on this host. It has no CPU limit, so it isn't held back." });
    expect(b.environments[0].footnote?.text).toBe("No memory limit is set on these containers, so memory shows without a ceiling.");
  });

  it("hides CPU and memory the SDK doesn't send, and points at Capture settings", () => {
    const [env] = body([inst({ resources: null })]).environments;
    expect(env.rows[0]).toMatchObject({ cpu: null, memory: null });
    expect(env.footnote?.link).toEqual({ label: "Capture settings", href: "/s/capture?app=orders-api" });
  });

  it("folds what stopped today under an environment, and says when one stopped reporting", () => {
    const b = body(
      [inst({ container_id: "c1" }), inst({ instance_id: "old", container_id: "c0", status: "silent", ended_at: "2027-01-02T09:02:00Z", ended_reason: "oom", process_start_time: "2027-01-02T05:50:00Z" }), inst({ instance_id: "s1", environment: "staging", status: "silent", last_seen_at: "2027-01-02T09:12:00Z" })],
      [],
      [
        { environment: "staging", status: "silent", last_seen_at: "2027-01-02T09:12:00Z", live_instances: 0 },
        { environment: "production", status: "reporting", last_seen_at: ago(5), live_instances: 1 },
      ],
    );
    expect(b.environments.map((e) => e.environment)).toEqual(["production", "staging"]);
    expect(b.environments[0].stopped).toMatchObject({ text: "1 stopped today · OOM killed at 09:02", tone: "danger" });
    expect(b.environments[0].stopped?.rows[0]).toMatchObject({ tone: "ended", sub: "OOM killed at 09:02 · ran 3 h 12 min" });
    expect(b.environments[1]).toMatchObject({ rows: [], count: "", note: "Not reporting since 09:12 · 1 instance then", noteTone: "danger" });
  });

  it("says Probably out of memory, never OOM killed, for a suspected OOM", () => {
    const [env] = body([inst({ container_id: "c1" })], [ev({ kind: "suspected_oom", container_id: "c1" })]).environments;
    expect(env.rows[0].flag).toBe("Probably ran out of memory today");
  });

  it("lists the app's facts in the About rail", () => {
    const about = Object.fromEntries(body([inst({})]).about);
    expect(about).toMatchObject({ Status: "Reporting", SDK: "Python SDK 0.6.1 · up to date", Framework: "FastAPI 0.115.0", Runtime: "Python 3.12.4", Created: "By an SDK" });
  });
});
