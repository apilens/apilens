// The Dependencies page's reads on the dashboard server, shared by the page and its route handlers:
// the list with its "was anything counted?" check, the summary and the example calls. Client
// components import only the answer types, with `import type`.
import "server-only";
import { type DependenciesQuery, type DependencyId, type ExampleCall, callTitle, explorerQuery, hasFilters } from "./dependencies";
import { type Dependencies, type DependencyApp, type DependencyLatencyRow, type DependencyTimeseries, type IdentityClient, identity } from "./identity";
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

/** How many example calls the drawer lists. */
const CALLS_LIMIT = 20;

type Session = Pick<ServerSession, "call">;
type Client = Pick<IdentityClient, "dependencies" | "dependencySpans" | "dependencyTimeseries" | "dependencyApps" | "dependencyLatency">;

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
  const { kind, system, target, operation } = q.open;
  const { spans } = await session.call((o) =>
    client.dependencySpans(
      project,
      {
        ...scoped(q),
        kind,
        system,
        target,
        // Otherwise the API takes an empty target for every target.
        has_target: true,
        ...(operation ? { operation } : {}),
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
