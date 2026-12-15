import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { type ExplorerData, type OverviewData, PerformanceView } from "@/components/performance/performance-view";
import { correlateFields, facetTotal, parsePerfQuery, perfHref, scopeConds, selectionCond } from "@/lib/apm";
import { getContext } from "@/lib/auth/server";
import { type DependencyKind, type RequestFacetField, identity } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { read } from "@/lib/server-read";
import { DEFAULT_RANGE, ENDPOINTS_LIMIT, TRAFFIC_RANGES } from "@/lib/traffic";

export const metadata: Metadata = { title: "Performance" };

type SearchParams = Record<string, string | string[] | undefined>;
const answer = <T,>(v: T | null | 404): T | null => (v === null || v === 404 ? null : v);
const DEP_KINDS: readonly DependencyKind[] = ["db", "http", "cache", "queue"];

// Performance: an Overview of response times, failures, dependencies and endpoints by time spent,
// and an Explorer that selects the slow (or failed) requests and shows which attribute values
// stand out in them against every request of the scope.
export default async function PerformancePage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const raw = await searchParams;
  const next = perfHref(project, parsePerfQuery(raw));
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  const { params: sp } = await withScopeDefaults(raw, {
    environments: found.project.environments ?? [],
    firstAt: async () => {
      const s = await read(next, (o) => identity().ingestStatus(project, o));
      return s === null || s === 404 ? null : s.first_at;
    },
    ranges: TRAFFIC_RANGES,
    fallbackRange: DEFAULT_RANGE,
  });
  const q = parsePerfQuery(sp);
  const api = identity();
  const scope = { range: q.range, ...(q.env ? { env: q.env } : {}) };

  // App names for the endpoints table and the app correlations (the API answers with app ids).
  const apps = answer(await read(next, (o) => api.projectApps(project, o)))?.apps ?? [];
  let overview: OverviewData | null = null;
  let explorer: ExplorerData | null = null;
  if (q.tab === "overview") {
    const [summary, series, latency, endpoints, ...deps] = await Promise.all([
      read(next, (o) => api.trafficSummary(project, scope, o)),
      read(next, (o) => api.trafficTimeseries(project, scope, o)),
      read(next, (o) => api.trafficLatency(project, scope, o)),
      read(next, (o) => api.listEndpoints(project, { ...scope, limit: ENDPOINTS_LIMIT }, o)),
      ...DEP_KINDS.map((kind) => read(next, (o) => api.dependencies(project, { ...scope, kind }, o))),
    ]);
    const s = answer(series);
    const e = answer(endpoints);
    overview = {
      summary: answer(summary),
      points: s ? (s.points ?? []) : null,
      latency: answer(latency),
      endpoints: e ? (e.endpoints ?? []) : null,
      deps: Object.fromEntries(
        DEP_KINDS.map((k, i) => {
          const d = answer(deps[i]);
          return [k, d ? (d.dependencies ?? []) : null];
        }),
      ) as OverviewData["deps"],
    };
  } else {
    // The threshold: the URL's, else the scope's p95.
    const latency = answer(await read(next, (o) => api.trafficLatency(project, scope, o)));
    const slowMs = q.slow || Math.max(1, Math.round(latency?.summary.p95_ms ?? 0));
    const base = scopeConds(q);
    const sel = [...base, selectionCond(q, slowMs)];
    const facet = (field: RequestFacetField, filter: string[]) =>
      read(next, (o) => api.requestFacets(project, { range: q.range, field, limit: 50, ...(filter.length ? { filter } : {}) }, o));
    const fields = correlateFields(q.mode);
    // The totals from the method facet: every request has a method, and neither filter is on it.
    const [timeline, selTotal, baseTotal, ...pairs] = await Promise.all([
      read(next, (o) => api.requestTimeline(project, { range: q.range, ...(base.length ? { filter: base } : {}) }, o)),
      facet("method", sel),
      facet("method", base),
      ...fields.flatMap((f) => [facet(f.field, sel), facet(f.field, base)]),
    ]);
    const failed = [selTotal, baseTotal, ...pairs].some((r) => answer(r) === null);
    explorer = {
      latency,
      slowMs,
      timeline: answer(timeline)?.buckets ?? null,
      selectionTotal: facetTotal(answer(selTotal)?.values),
      baselineTotal: facetTotal(answer(baseTotal)?.values),
      facets: failed
        ? null
        : fields.map((f, i) => ({
            field: f,
            selection: answer(pairs[2 * i])?.values ?? [],
            baseline: answer(pairs[2 * i + 1])?.values ?? [],
          })),
    };
  }
  return (
    <AppShell context={context} project={project} view="performance">
      <PerformanceView project={project} query={q} environments={found.project.environments ?? []} overview={overview} explorer={explorer} apps={apps} />
    </AppShell>
  );
}
