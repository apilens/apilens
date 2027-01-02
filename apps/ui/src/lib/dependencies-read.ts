// The Dependencies page's reads on the dashboard server, shared by the page and its route handlers:
// the list with its "was anything counted?" check, the summary and the example calls. Client
// components import only the answer types, with `import type`.
import "server-only";
import { type DependenciesQuery, type DependencyId, type ExampleCall, callTitle, dependencyKey, explorerQuery, hasFilters } from "./dependencies";
import {
  type Dependencies,
  type DependencyApp,
  type DependencyEndpoint,
  type DependencyFilterQuery,
  type DependencyLatencyRow,
  type DependencyStatusCodes,
  type DependencyTimeseries,
  type IdentityClient,
  identity,
} from "./identity";
import { type ServerSession, isSessionExpired } from "./server-session";
import { scopeParams } from "./traces";
import { STORED_CHECK_MS, logReadFailure } from "./traces-read";

/** What the time summary shows. */
export type DependenciesSummary = Pick<Dependencies, "requests" | "request_ms" | "kinds">;

export interface DependenciesPage extends DependenciesSummary, Pick<Dependencies, "dependencies" | "more"> {
  /** False only when a read showed no dependency in the last 7 days of every environment. */
  counted: boolean;
}

// Answers of the route handlers; a failure is `{ ok: false, code, next? }`.
export type DependenciesAnswer = { ok: true } & DependenciesPage;
export type SummaryAnswer = { ok: true } & DependenciesSummary;
export type CallsAnswer = { ok: true; calls: ExampleCall[] };
export type TimeseriesAnswer = { ok: true } & DependencyTimeseries;
export type AppsAnswer = { ok: true; apps: DependencyApp[] };
export type LatencyAnswer = { ok: true; dependencies: DependencyLatencyRow[] };

/** The drawer's Overview of one dependency: its calls over time, and the estimates that failed or do not apply as null. */
export interface DependencyOverview {
  timeseries: DependencyTimeseries;
  /** From stored spans; null when none is stored, "failed" when the read failed. */
  latency: DependencyLatencyRow | null | "failed";
  /** HTTP only; null for another kind, "failed" when the read failed. */
  status: DependencyStatusCodes | null | "failed";
}
/** One app's calls to the open dependency. */
export interface DependencyAppCalls {
  app_id: string;
  name: string;
  calls: number;
  errors: number;
  total_ms: number;
}
export type OverviewAnswer = { ok: true } & DependencyOverview;
export type EndpointsAnswer = { ok: true; endpoints: DependencyEndpoint[]; more: number };
export type AppCallsAnswer = { ok: true; apps: DependencyAppCalls[]; more: number };

/** How many endpoints the drawer lists, and how many apps it reads, the busiest first. */
const ENDPOINTS_LIMIT = 50;
const APPS_LIMIT = 10;

/** How many example calls the drawer lists. */
const CALLS_LIMIT = 20;

type Session = Pick<ServerSession, "call">;
type Client = Pick<
  IdentityClient,
  "dependencies" | "dependencySpans" | "dependencyTimeseries" | "dependencyApps" | "dependencyLatency" | "dependencyStatusCodes" | "dependencyEndpoints"
>;

/** The filter that names one dependency. Otherwise the API takes an empty target for every target. */
const oneDependency = ({ kind, system, target, operation }: DependencyId) => ({
  kind,
  system,
  target,
  has_target: true,
  ...(operation ? { operation } : {}),
}) satisfies DependencyFilterQuery;

/** The time, environment, app and endpoint, which every read takes. */
const scoped = (q: DependenciesQuery) => ({ ...scopeParams(explorerQuery(q)), ...(q.path ? { method: q.method, path: q.path } : {}) });

const summaryOf = (d: Dependencies): DependenciesSummary => ({ requests: d.requests, request_ms: d.request_ms, kinds: d.kinds ?? [] });

const pageOf = (d: Dependencies): DependenciesPage => ({
  ...summaryOf(d),
  dependencies: d.dependencies ?? [],
  more: d.more,
  counted: true,
});

/**
 * The table, and without a kind the summary too. When it is empty and nothing narrows it, one more
 * read asks whether any dependency was counted in the last 7 days, in any environment. A check that
 * failed or took too long says nothing, so `counted` stays true.
 */
export async function readDependencies(session: Session, project: string, q: DependenciesQuery, client: Client = identity()): Promise<DependenciesPage> {
  const page = pageOf(await session.call((o) => client.dependencies(project, { ...scoped(q), ...(q.dep ? { kind: q.dep } : {}) }, o)));
  if (page.dependencies.length > 0 || hasFilters(q)) return page;
  // The read itself already covered the last 7 days of every environment.
  if (q.range === "7d" && !q.from && !q.env) return { ...page, counted: false };
  try {
    const any = await session.call((o) => client.dependencies(project, { range: "7d" }, { ...o, signal: AbortSignal.timeout(STORED_CHECK_MS) }));
    return { ...page, counted: (any.dependencies ?? []).length > 0 };
  } catch (err) {
    // The session is over whichever read finds out.
    if (isSessionExpired(err)) throw err;
    logReadFailure("dependencies/counted", err);
    return page;
  }
}

/** The summary while a kind is set: the totals of the same read without the kind. Its rows, up to 200, are not sent on. */
export async function readSummary(session: Session, project: string, q: DependenciesQuery, client: Client = identity()): Promise<DependenciesSummary> {
  return summaryOf(await session.call((o) => client.dependencies(project, scoped(q), o)));
}

/**
 * Where the request time went over the range, bucket by bucket: own code and each kind. Every kind
 * is in each point, so the kind filter does not change the read, only what the chart lifts out.
 */
export async function readTimeseries(session: Session, project: string, q: DependenciesQuery, client: Client = identity()): Promise<DependencyTimeseries> {
  const t = await session.call((o) => client.dependencyTimeseries(project, scoped(q), o));
  return { ...t, points: t.points ?? [] };
}

/** Each app's calls in the time, environment and endpoint, for the sidebar's App counts: every app, whatever the app filter is. */
export async function readApps(session: Session, project: string, q: DependenciesQuery, client: Client = identity()): Promise<DependencyApp[]> {
  const { apps } = await session.call((o) => client.dependencyApps(project, scoped({ ...q, app: "" }), o));
  return apps ?? [];
}

/** Per-call latency of the dependencies of the table's state (kind included), estimated from stored spans, for p95. */
export async function readLatency(session: Session, project: string, q: DependenciesQuery, client: Client = identity()): Promise<DependencyLatencyRow[]> {
  const { dependencies } = await session.call((o) => client.dependencyLatency(project, { ...scoped(q), ...(q.dep ? { kind: q.dep } : {}) }, o));
  return dependencies ?? [];
}

/**
 * The stored calls to the open dependency, with only what the drawer shows: a span's attributes can
 * hold a customer's statements and URLs, and stay here.
 */
export async function readCalls(session: Session, project: string, q: DependenciesQuery & { open: DependencyId }, client: Client = identity()): Promise<ExampleCall[]> {
  const { spans } = await session.call((o) =>
    client.dependencySpans(
      project,
      {
        ...scoped(q),
        ...oneDependency(q.open),
        ...(q.failed ? { status: "error" } : {}),
        sort: q.sort,
        limit: CALLS_LIMIT,
      },
      o,
    ),
  );
  return (spans ?? []).map((s) => ({
    trace_id: s.trace_id,
    span_id: s.span_id,
    title: callTitle(s, q.open),
    start: s.start,
    duration_ms: s.duration_ms,
    failed: s.status === "error",
    method: s.method,
    path: s.path,
  }));
}

/**
 * The drawer's Overview: the open dependency's calls over time (exact), its per-call percentiles and,
 * for HTTP, its status codes (estimates from stored spans). Only the time series must succeed.
 */
export async function readOverview(session: Session, project: string, q: DependenciesQuery & { open: DependencyId }, client: Client = identity()): Promise<DependencyOverview> {
  const one = oneDependency(q.open);
  const settle = <T>(p: Promise<T>): Promise<T | "failed"> =>
    p.catch((err) => {
      if (isSessionExpired(err)) throw err;
      logReadFailure("dependencies/detail", err);
      return "failed" as const;
    });
  const { kind: _kind, ...notKind } = one;
  const [timeseries, latency, status] = await Promise.all([
    session.call((o) => client.dependencyTimeseries(project, { ...scoped(q), ...one }, o)),
    settle(session.call((o) => client.dependencyLatency(project, { ...scoped(q), kind: q.open.kind }, o)).then((l) => (l.dependencies ?? []).find((d) => dependencyKey(d) === dependencyKey(q.open)) ?? null)),
    q.open.kind === "http" ? settle(session.call((o) => client.dependencyStatusCodes(project, { ...scoped(q), ...notKind }, o))) : Promise.resolve(null),
  ]);
  return { timeseries, latency, status };
}

/** The endpoints that call the open dependency, by its time in them. */
export async function readEndpoints(session: Session, project: string, q: DependenciesQuery & { open: DependencyId }, client: Client = identity()): Promise<{ endpoints: DependencyEndpoint[]; more: number }> {
  const { endpoints, more } = await session.call((o) => client.dependencyEndpoints(project, { ...scoped(q), ...oneDependency(q.open), limit: ENDPOINTS_LIMIT }, o));
  return { endpoints: endpoints ?? [], more: more ?? 0 };
}

/**
 * Which apps call the open dependency. The apps read has no dependency filter, so the busiest apps
 * (at most ten; only the app filter's own, when set) each read the dependency's totals.
 */
export async function readAppCalls(session: Session, project: string, q: DependenciesQuery & { open: DependencyId }, client: Client = identity()): Promise<{ apps: DependencyAppCalls[]; more: number }> {
  const all = (await readApps(session, project, q, client)).filter((a) => !q.app || a.app_id === q.app);
  const busiest = [...all].sort((a, b) => b.dependency_ms - a.dependency_ms || b.requests - a.requests).slice(0, APPS_LIMIT);
  const one = oneDependency(q.open);
  const totals = await Promise.all(busiest.map((a) => session.call((o) => client.dependencyTimeseries(project, { ...scoped({ ...q, app: a.app_id }), ...one }, o))));
  const apps = busiest
    .map((a, i) => ({ app_id: a.app_id, name: a.name, calls: totals[i].totals.calls, errors: totals[i].totals.errors, total_ms: totals[i].totals.total_ms }))
    .filter((a) => a.calls > 0)
    .sort((a, b) => b.total_ms - a.total_ms || b.calls - a.calls);
  return { apps, more: Math.max(0, all.length - busiest.length) };
}
