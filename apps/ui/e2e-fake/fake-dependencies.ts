// The query role's dependencies for the fake server: `GET /dependencies`, `/dependencies/spans`,
// `/dependencies/timeseries`, `/dependencies/apps`, `/dependencies/latency`, `/dependencies/endpoints` and
// `/dependencies/status-codes` over seeded groups and spans, with the API's
// filters, order and limits (internal/analytics/query/traces.go, dependency_detail.go). `fake-identity.ts` checks the user and the project first.
// Types only are imported, because Node runs this file as it is.
import type { Dependencies, DependencyApp, DependencyApps, DependencyEndpoint, DependencyEndpoints, DependencyKind, DependencyLatency, DependencyLatencyRow, DependencyStatusCodes, DependencyRow, DependencySpan, DependencySpans, DependencyTime, DependencyTimeseries } from "../src/lib/identity.ts";

/** Whose requests made the calls, and when; what it leaves out is production, no app, no endpoint and now. */
interface Caller {
  environment?: string;
  app_id?: string;
  method?: string;
  path?: string;
  start?: string;
}
/** What one endpoint's requests counted of one dependency. */
export interface FakeGroup extends Caller {
  kind: DependencyKind;
  system: string;
  target?: string;
  operation?: string;
  /** Requests that called it; every call was its own request when left out. */
  requests?: number;
  calls: number;
  errors?: number;
  total_ms: number;
  max_ms?: number;
}
/** One endpoint's requests, whether or not they called anything. */
export interface FakeRequests extends Caller {
  requests: number;
  request_ms: number;
}
/** A stored span that is a call. */
export interface FakeCall extends Caller {
  kind: DependencyKind;
  system: string;
  target?: string;
  operation?: string;
  trace_id: string;
  span_id: string;
  name: string;
  duration_ms: number;
  status?: "ok" | "error" | "unset";
  attributes?: Record<string, string>;
}

/**
 * The reads a test can make fail or wait: `kind` is the list of one kind, `check` the 7 days of every
 * environment and nothing else, `all` any other list, `calls` the stored spans, `timeseries` the
 * time over the range, `apps` each app's calls and `latency` the per-call estimates.
 */
export type DependencyReadName = "all" | "kind" | "check" | "calls" | "timeseries" | "apps" | "latency" | "endpoints" | "status";

export interface DependencySeed {
  requests?: FakeRequests[];
  groups?: FakeGroup[];
  calls?: FakeCall[];
  fail?: DependencyReadName[];
  delay_ms?: Partial<Record<DependencyReadName, number>>;
}

let seed: DependencySeed = {};
let reads: { read: DependencyReadName; query: Record<string, string> }[] = [];

/** Replaces every seeded number, call, failure and delay, and forgets the reads; `{}` is a project that calls nothing. */
export function seedDependencies(next: DependencySeed): void {
  seed = next;
  reads = [];
}
/** The reads answered (or failed) since the last seed, oldest first, without `project`. */
export const dependencyReads = () => reads;

type Answer = { status: 200; body: Dependencies | DependencySpans | DependencyTimeseries | DependencyApps | DependencyLatency | DependencyEndpoints | DependencyStatusCodes } | { status: 422 | 503; code: string };

/** The bucket of each range, as the rollups read it. */
const BUCKET_S: Record<string, number> = { "1h": 60, "6h": 300, "24h": 1800, "7d": 10_800 };
const KIND_MS = { db: "db_ms", http: "http_ms", cache: "cache_ms", queue: "queue_ms", other: "other_ms" } as const;

const RANGE_MS: Record<string, number> = { "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000, "7d": 604_800_000 };
/** The most dependencies the API lists. */
const LISTED = 200;

const sum = <T>(list: readonly T[], of: (t: T) => number) => list.reduce((n, t) => n + of(t), 0);
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

export async function dependenciesAnswer(path: string, p: URLSearchParams): Promise<Answer> {
  const { requests = [], groups = [], calls = [], fail = [], delay_ms: delays = {} } = seed;
  const get = (key: string) => p.get(key) ?? "";
  const query = Object.fromEntries([...p].filter(([k]) => k !== "project"));
  const read: DependencyReadName = path.endsWith("/spans")
    ? "calls"
    : path.endsWith("/timeseries")
      ? "timeseries"
      : path.endsWith("/apps")
        ? "apps"
        : path.endsWith("/latency")
          ? "latency"
          : path.endsWith("/endpoints")
            ? "endpoints"
            : path.endsWith("/status-codes")
              ? "status"
        : get("kind")
          ? "kind"
          : Object.keys(query).length === 1 && query.range === "7d"
            ? "check"
            : "all";
  reads.push({ read, query });
  // Taken before the wait, so a test can change what the next read does while this one waits.
  const wait = delays[read] ?? 0;
  if (wait) await new Promise((done) => setTimeout(done, wait));
  if (fail.includes(read)) return { status: 503, code: "unavailable" };

  const to = Date.parse(get("to")) || Date.now() + 1000;
  const from = Date.parse(get("from")) || to - (RANGE_MS[get("range")] ?? RANGE_MS["24h"]);
  const inScope = (c: Caller) => {
    const at = c.start ? Date.parse(c.start) : Date.now();
    return (
      at >= from && at < to &&
      (!get("env") || (c.environment ?? "production") === get("env")) &&
      (!get("app") || c.app_id === get("app")) &&
      (!get("method") || c.method === get("method").toUpperCase()) &&
      (!get("path") || c.path === get("path"))
    );
  };
  const window = { range: get("range") || "24h", from: new Date(from).toISOString(), to: new Date(to).toISOString() };

  /** The target filter: an empty target is every target unless `has_target` says it means the empty one. */
  const targets = (g: { target?: string }) => (!get("target") && get("has_target") !== "true") || (g.target ?? "") === get("target");
  const oneOf = (g: FakeGroup | FakeCall) =>
    inScope(g) && (!get("kind") || g.kind === get("kind")) && (!get("system") || g.system === get("system")) && targets(g) && (!get("operation") || (g.operation ?? "") === get("operation"));

  if (read === "endpoints") {
    const byPath = new Map<string, FakeGroup[]>();
    for (const g of groups.filter(oneOf)) byPath.set(`${g.method ?? "GET"} ${g.path ?? "/"}`, [...(byPath.get(`${g.method ?? "GET"} ${g.path ?? "/"}`) ?? []), g]);
    const endpoints = [...byPath.values()].map((list): DependencyEndpoint => {
      const [{ method = "GET", path = "/" }] = list;
      const rs = requests.filter((r) => inScope(r) && (r.method ?? "GET") === method && (r.path ?? "/") === path);
      const n = { requests: sum(rs, (r) => r.requests), request_ms: sum(rs, (r) => r.request_ms), calling: sum(list, (g) => g.requests ?? g.calls), calls: sum(list, (g) => g.calls), errors: sum(list, (g) => g.errors ?? 0), total_ms: sum(list, (g) => g.total_ms) };
      return {
        method, path, requests: n.requests, request_ms: n.request_ms, calling_requests: n.calling, calls: n.calls, errors: n.errors, total_ms: n.total_ms,
        avg_ms: round(n.total_ms / n.calls, 2), calls_per_request: round(n.calls / n.calling, 2), error_rate: round(n.errors / n.calls, 4),
        share_of_request_ms: n.request_ms ? round(n.total_ms / n.request_ms, 4) : null,
      } as DependencyEndpoint;
    });
    endpoints.sort((a, b) => b.total_ms - a.total_ms);
    const limit = Number(get("limit") || 20);
    return { status: 200, body: { ...window, endpoints: endpoints.slice(0, limit), more: Math.max(0, endpoints.length - limit) } };
  }

  if (read === "status") {
    // Every stored call stands for itself; its code is `http.response.status_code`, else 502 for a failed call and 200.
    const found = calls.filter((c) => c.kind === "http" && oneOf(c));
    const codeOf = (c: FakeCall) => Number(c.attributes?.["http.response.status_code"]) || (c.status === "error" ? 502 : 200);
    const codes = new Map<number, number>();
    for (const c of found) codes.set(codeOf(c), (codes.get(codeOf(c)) ?? 0) + 1);
    const inClass = (lo: number) => sum([...codes].filter(([k]) => k >= lo && k < lo + 100), ([, n]) => n);
    return {
      status: 200,
      body: {
        ...window, stored_calls: found.length, samples: found.length, estimated_calls: found.length, margin: 0, reliability: "exact",
        success: inClass(200), redirects: inClass(300), client_errors: inClass(400), server_errors: inClass(500), no_status: 0,
        failed: found.filter((c) => c.status === "error").length,
        codes: [...codes].map(([status_code, n]) => ({ status_code, calls: n })).sort((a, b) => b.calls - a.calls),
      },
    };
  }

  if (read === "latency") {
    // Every stored call stands for itself here (weight 1), so the estimates are exact: the nearest-rank percentiles.
    const found = calls.filter((c) => inScope(c) && (!get("kind") || c.kind === get("kind")));
    const groups = new Map<string, FakeCall[]>();
    for (const c of found) {
      const key = JSON.stringify([c.kind, c.system, c.target ?? "", c.operation ?? ""]);
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    const at = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
    const dependencies = [...groups.values()].map((list): DependencyLatencyRow => {
      const d = list.map((c) => c.duration_ms).sort((a, b) => a - b);
      const [{ kind, system, target = "", operation = "" }] = list;
      return { kind, system, target, operation, samples: d.length, estimated_calls: d.length, margin: 0, reliability: "exact", p50_ms: at(d, 0.5), p95_ms: at(d, 0.95), p99_ms: at(d, 0.99) };
    });
    return { status: 200, body: { ...window, dependencies, more: 0 } };
  }

  if (read === "calls") {
    if (!["db", "http", "cache", "queue", "other"].includes(get("kind"))) return { status: 422, code: "validation_failed" };
    const found = calls.filter(
      (c) =>
        inScope(c) &&
        c.kind === get("kind") &&
        (!get("system") || c.system === get("system")) &&
        ((!get("target") && get("has_target") !== "true") || (c.target ?? "") === get("target")) &&
        (!get("operation") || c.operation === get("operation").toUpperCase()) &&
        (!get("status") || (c.status ?? "ok") === get("status")),
    );
    const spans = found.map((c): DependencySpan => ({
      trace_id: c.trace_id,
      span_id: c.span_id,
      name: c.name,
      service_name: "payments-api",
      start: c.start ?? new Date().toISOString(),
      duration_ms: c.duration_ms,
      status: c.status ?? "ok",
      method: c.method ?? "",
      path: c.path ?? "",
      consumer_id: "",
      attributes: c.attributes ?? {},
    }));
    const latest = (a: DependencySpan, b: DependencySpan) => Date.parse(b.start) - Date.parse(a.start) || a.span_id.localeCompare(b.span_id);
    spans.sort((a, b) => (get("sort") === "latest" ? 0 : b.duration_ms - a.duration_ms) || latest(a, b));
    return { status: 200, body: { ...window, spans: spans.slice(0, Number(get("limit") || 20)) } };
  }

  if (read === "timeseries" || read === "apps") {
    const at = (c: Caller) => (c.start ? Date.parse(c.start) : Date.now());
    /** What a set of requests and the groups of their calls add up to. */
    const time = (rs: readonly FakeRequests[], gs: readonly FakeGroup[]): DependencyTime => {
      const t: DependencyTime = { requests: sum(rs, (r) => r.requests), request_ms: sum(rs, (r) => r.request_ms), db_ms: 0, http_ms: 0, cache_ms: 0, queue_ms: 0, other_ms: 0, app_ms: 0, calls: 0, errors: 0, total_ms: 0 };
      for (const g of gs) {
        t[KIND_MS[g.kind]] += g.total_ms;
        t.calls += g.calls;
        t.errors += g.errors ?? 0;
        t.total_ms += g.total_ms;
      }
      t.app_ms = Math.max(0, t.request_ms - t.total_ms);
      return t;
    };
    const rs = requests.filter(inScope);
    // Apps are read without the app filter; the time series takes the dependency filter.
    const gs = groups.filter(
      (g) => inScope(g) && (!get("kind") || g.kind === get("kind")) && (!get("system") || g.system === get("system")) && targets(g) && (!get("operation") || (g.operation ?? "") === get("operation")),
    );
    if (read === "apps") {
      const ids = [...new Set([...rs, ...gs].map((c) => c.app_id ?? "").filter(Boolean))];
      const apps = ids.map((app_id): DependencyApp => {
        const t = time(rs.filter((r) => r.app_id === app_id), gs.filter((g) => g.app_id === app_id));
        return {
          app_id, slug: "", name: "", requests: t.requests, request_ms: t.request_ms, dependency_ms: t.total_ms,
          db_ms: t.db_ms, http_ms: t.http_ms, other_ms: t.cache_ms + t.queue_ms + t.other_ms, calls: t.calls, errors: t.errors,
          share_of_request_ms: t.request_ms ? round(t.total_ms / t.request_ms, 4) : null,
        };
      });
      return { status: 200, body: { ...window, apps: apps.sort((a, b) => b.dependency_ms - a.dependency_ms) } };
    }
    const step = (BUCKET_S[get("range")] ?? BUCKET_S["24h"]) * 1000;
    const start = Math.floor(from / step) * step;
    const points = [];
    for (let b = start; b < to; b += step) {
      const inBucket = (c: Caller) => at(c) >= b && at(c) < b + step;
      points.push({ ts: new Date(b).toISOString(), ...time(rs.filter(inBucket), gs.filter(inBucket)) });
    }
    return { status: 200, body: { ...window, range: window.range as DependencyTimeseries["range"], bucket_seconds: step / 1000, totals: time(rs, gs), points } };
  }

  // The requests are of the whole scope, whatever kind is asked for.
  const scoped = requests.filter(inScope);
  const total = { requests: sum(scoped, (r) => r.requests), request_ms: sum(scoped, (r) => r.request_ms) };
  const counted = groups.filter((g) => inScope(g) && (!get("kind") || g.kind === get("kind")));
  const by = <K extends string>(key: (g: FakeGroup) => K) => {
    const out = new Map<K, FakeGroup[]>();
    for (const g of counted) out.set(key(g), [...(out.get(key(g)) ?? []), g]);
    return [...out.values()];
  };
  const kinds = by((g) => g.kind)
    .map((list) => ({ kind: list[0].kind, calls: sum(list, (g) => g.calls), errors: sum(list, (g) => g.errors ?? 0), total_ms: sum(list, (g) => g.total_ms) }))
    .sort((a, b) => b.total_ms - a.total_ms || b.calls - a.calls || a.kind.localeCompare(b.kind));
  const nameOf = (g: Pick<FakeGroup, "kind" | "system" | "target" | "operation">) => JSON.stringify([g.kind, g.system, g.target ?? "", g.operation ?? ""]);
  const dependencies = by(nameOf)
    .map((list): DependencyRow => {
      const [{ kind, system, target = "", operation = "" }] = list;
      const n = { requests: sum(list, (g) => g.requests ?? g.calls), calls: sum(list, (g) => g.calls), errors: sum(list, (g) => g.errors ?? 0), total_ms: sum(list, (g) => g.total_ms) };
      const avg = n.total_ms / n.calls;
      return {
        kind, system, target, operation, ...n,
        avg_ms: round(avg, 2),
        max_ms: Math.max(...list.map((g) => g.max_ms ?? avg)),
        calls_per_request: round(n.calls / n.requests, 2),
        request_p50_ms: 0,
        request_p95_ms: 0,
        share_of_request_ms: total.request_ms ? round(n.total_ms / total.request_ms, 4) : null,
        share_of_requests: total.requests ? round(n.requests / total.requests, 4) : null,
      };
    })
    .sort((a, b) => b.total_ms - a.total_ms || b.calls - a.calls || nameOf(a).localeCompare(nameOf(b)));
  return { status: 200, body: { ...window, ...total, kinds, dependencies: dependencies.slice(0, LISTED), more: Math.max(0, dependencies.length - LISTED) } };
}
