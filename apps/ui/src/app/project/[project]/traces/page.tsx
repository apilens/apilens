import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { TracesMenu } from "@/components/traces/menu";
import { type TracesData, TracesView } from "@/components/traces/traces-view";
import { getContext } from "@/lib/auth/server";
import { CONSUMER_RANGES, DEFAULT_RANGE } from "@/lib/consumers";
import { depFilter } from "@/lib/dependencies";
import { identity } from "@/lib/identity";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { findProject } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { read, readPage } from "@/lib/server-read";
import { ENDPOINT_FILTER_LIMIT, MAX_TRACE_OFFSET, type TracesQuery, containsParams, filterParams, listParams, parseDepKey, parseTracesQuery, scopeParams, spanKinds, spanStatsParams, tracesHref } from "@/lib/traces";

export const metadata: Metadata = { title: "Traces" };

const answer = <T,>(v: T | null | 404): T | null => (v === null || v === 404 ? null : v);

/** The open tab's reads: a page of traces, or the dependencies, where the time goes, and the open dependency's detail, or the span names of the stored spans. */
async function load(project: string, q: TracesQuery, params: SearchParams, next: string): Promise<TracesData> {
  const api = identity();
  const scope = scopeParams(q);
  if (q.tab === "spans") {
    const stats = await read(next, (o) => api.spanStats(project, spanStatsParams(q), o));
    return { tab: "spans", stats: answer(stats) };
  }
  if (q.tab === "dependencies") {
    const open = q.dep ? parseDepKey(q.dep) : null;
    const dep = open ? depFilter(open) : null;
    const none = Promise.resolve(undefined);
    // The breakdown and the open dependency's chart are one read: its calls are of `dep`, its parts of the whole scope.
    const [deps, latency, time, apps, callers, consumers, examples] = await Promise.all([
      read(next, (o) => api.dependencies(project, { ...scope, ...(q.kind ? { kind: q.kind } : {}) }, o)),
      // The per-call percentiles, estimated from stored spans (ADR 0018); the table shows dashes without them.
      read(next, (o) => api.dependencyLatency(project, { ...scope, ...(q.kind ? { kind: q.kind } : {}) }, o)),
      read(next, (o) => api.dependencyTimeseries(project, { ...scope, ...(dep ?? {}) }, o)),
      // Per app only across apps: one app's page has nothing to compare.
      q.app ? none : read(next, (o) => api.dependencyApps(project, { range: scope.range, env: scope.env, from: scope.from, to: scope.to, method: scope.method, path: scope.path }, o)),
      dep ? read(next, (o) => api.dependencyEndpoints(project, { ...scope, ...dep, limit: 20 }, o)) : none,
      dep ? read(next, (o) => api.dependencyConsumers(project, { ...scope, ...dep, limit: 20 }, o)) : none,
      dep ? read(next, (o) => api.dependencySpans(project, { ...scope, ...dep, sort: "slowest", limit: 20 }, o)) : none,
    ]);
    const maybe = <T,>(v: T | null | 404 | undefined) => (v === undefined ? undefined : answer(v));
    return { tab: "dependencies", deps: answer(deps), latency: answer(latency), time: answer(time), apps: maybe(apps), callers: maybe(callers), consumers: maybe(consumers), examples: maybe(examples) };
  }
  if (q.span) {
    // A span search reads the stored spans of the window: by name, and by what the span calls.
    const { method: _m, path: _p, ...window } = scope;
    const search = await read(next, (o) => api.spanSearch(project, { ...window, name: q.span, ...containsParams(q), sort: q.sort === "latest" ? "latest" : "slowest", limit: 50 }, o));
    return { tab: "traces", list: undefined, histogram: undefined, search: answer(search) };
  }
  const page = parsePage(params);
  // The list and the durations of the same filter, side by side.
  const [list, histogram] = await Promise.all([
    readPage(
      page,
      MAX_TRACE_OFFSET,
      (offset) => read(next, (o) => api.traces(project, { ...scope, ...listParams(q), limit: page.per, offset }, o)),
      (l) => ({ rows: l.traces.length, total: l.total }),
    ),
    read(next, (o) => api.traceHistogram(project, { ...scope, ...filterParams(q) }, o)),
  ]);
  return { tab: "traces", list: answer(list), histogram: answer(histogram), search: undefined };
}

// The Traces view (ADR 0012): the project's stored traces, latest or slowest first (Traces), and
// what its requests call, exact from the never-sampled request summaries (Dependencies), and where
// the stored spans' time goes by span name, estimated (Spans, ADR 0018).
export default async function TracesPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const raw = await searchParams;
  const next = tracesHref(project, parseTracesQuery(raw));
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  const { params: sp } = await withScopeDefaults(raw, {
    environments: found.project.environments ?? [],
    firstAt: async () => {
      const s = await read(next, (o) => identity().ingestStatus(project, o));
      return s === null || s === 404 ? null : s.first_at;
    },
    ranges: CONSUMER_RANGES,
    fallbackRange: DEFAULT_RANGE,
  });
  const q = parseTracesQuery(sp);
  // The sidebar's endpoints are those of the scope without the endpoint filter, so another can be picked.
  const [data, eps] = await Promise.all([
    load(project, q, sp, next),
    q.tab === "traces" && q.span
      ? Promise.resolve(undefined)
      : read(next, (o) => identity().listEndpoints(project, { range: q.range, ...(q.env ? { env: q.env } : {}), ...(q.app ? { app: q.app } : {}), ...(q.from && q.to ? { from: q.from, to: q.to } : {}), limit: ENDPOINT_FILTER_LIMIT }, o)),
  ]);
  const endpoints = eps === undefined ? undefined : eps === null || eps === 404 ? null : (eps.endpoints ?? []).filter((e) => !e.discovered_only);
  return (
    <AppShell context={context} project={project} view="traces" menu={<TracesMenu project={project} query={q} environments={found.project.environments ?? []} endpoints={endpoints} spanKinds={data.tab === "spans" ? spanKinds(data.stats?.spans, q.spanKind) : undefined} />}>
      <TracesView project={project} query={q} params={sp} data={data} />
    </AppShell>
  );
}
