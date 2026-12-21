import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { type ConsumersData, ConsumersView } from "@/components/consumers/consumers";
import { ConsumersMenu } from "@/components/consumers/menu";
import { getContext } from "@/lib/auth/server";
import { pickConsumerSdks } from "@/lib/consumer-setup";
import { CONSUMER_RANGES, type ConsumersQuery, DEFAULT_RANGE, consumersHref, parseConsumersQuery } from "@/lib/consumers";
import { type ConsumersList, identity } from "@/lib/identity";
import { consumerCountsOf, whenLogsOn } from "@/lib/log-counts";
import { type PageState, type SearchParams, parsePage } from "@/lib/pagination";
import { findProject, released } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { read, readPage } from "@/lib/server-read";

export const metadata: Metadata = { title: "Consumers" };

/** The largest offset the lists take. */
const MAX_LIST_OFFSET = 100_000;

async function load(project: string, q: ConsumersQuery, page: PageState, next: string, logs: boolean): Promise<ConsumersData> {
  const api = identity();
  // A picked window replaces the range on every read (the chart selection, the date picker).
  const env = { ...(q.env ? { env: q.env } : {}), ...(q.from && q.to ? { from: q.from, to: q.to } : {}) };
  // Every filter in the bar narrows the list (the consumers read takes them all).
  const scope = {
    ...env,
    ...(q.app ? { app: q.app } : {}),
    ...(q.method ? { method: q.method } : {}),
    ...(q.path ? { path: q.path } : {}),
    ...(q.pathLike ? { path_contains: q.pathLike } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.groupLike ? { group_contains: q.groupLike } : {}),
  };
  // The filter bar's Method and Endpoint values: requests per method and route in the range and
  // environment (request facets).
  const facet = (field: "method" | "path" | "status", limit: number) =>
    read(next, (o) =>
      api.requestFacets(project, { range: q.range, field, limit, ...(q.from && q.to ? { from: q.from, to: q.to } : {}), ...(q.env ? { filter: [`env:eq:${q.env}`] } : {}) }, o),
    );
  const [list, anonymous, groupFacet, apps, methods, paths, statuses, detail] = await Promise.all([
    readPage<ConsumersList>(
      page,
      MAX_LIST_OFFSET,
      (offset) =>
        read(next, (o) =>
          api.listConsumers(
            project,
            { range: q.range, ...scope, sort: q.sort, limit: page.per, offset, ...(q.group ? { group: q.group } : {}), ...(q.q ? { search: q.q } : {}), deps: true },
            o,
          ),
        ),
      (l) => ({ rows: (l.consumers ?? []).length, total: l.total }),
    ),
    // The stats' anonymous requests (no list is shown for them).
    read(next, (o) => api.listAnonymousCallers(project, { range: q.range, ...env, limit: 1 }, o)),
    // The sidebar's Group section and the filter bar's Group values: every group with its users.
    read(next, (o) => api.listConsumerGroupTraffic(project, { range: q.range, ...env, sort: "consumers", limit: GROUP_FACETS }, o)),
    read(next, (o) => api.projectApps(project, o)),
    facet("method", 12),
    facet("path", 50),
    // The sidebar's Level and Status sections, and the bar's Status values: requests per code.
    facet("status", 30),
    q.consumer ? read(next, (o) => api.getConsumer(project, q.consumer as string, { range: q.range, ...env, limit: DRAWER_ROWS }, o)) : Promise.resolve(null),
  ]);
  // WARNING-and-above Application logs per listed consumer; none are read while the Logs section is off.
  const listed = (list === null || list === 404 ? [] : (list.consumers ?? [])).map((c) => c.consumer_id);
  const logCounts = await whenLogsOn(logs, () =>
    consumerCountsOf(listed, (filter) =>
        read(next, (o) => api.logFacets(project, { range: q.range, ...env, filter: ["level:gte:warning", ...filter], field: "consumer", limit: 50 }, o)).then((f) => (f === 404 ? null : f)),
    ),
  );
  const ok = <T,>(v: T | null | 404): T | null => (v === null || v === 404 ? null : v);
  const l = ok(list);
  const filtered = Boolean(q.q || q.group || q.app || q.method || q.path || q.pathLike || q.groupLike || q.status);
  const nobody = l !== null && l.summary.consumers === 0 && l.total === 0 && !filtered;
  const values = (f: { values: { value: string; label: string; count: number }[] | null } | null) =>
    (f?.values ?? []).map((v) => ({ value: v.value, label: v.label || v.value, count: v.count }));
  return {
    list: l,
    anonymous: ok(anonymous),
    groupFacet: ok(groupFacet)?.groups ?? null,
    apps: ok(apps)?.apps ?? [],
    methods: values(ok(methods)).map((m) => ({ ...m, value: m.value.toUpperCase(), label: m.value.toUpperCase() })),
    paths: values(ok(paths)),
    statuses: values(ok(statuses)).filter((v) => /^\d{3}$/.test(v.value)),
    detail: !q.consumer ? undefined : detail === 404 ? { kind: "missing" } : detail === null ? { kind: "error" } : { kind: "ok", consumer: detail },
    logCounts,
    sdks: nobody ? await loadSdks(project, next) : null,
  };
}

/** The most groups the sidebar and the filter bar list. */
const GROUP_FACETS = 100;
/** Recent requests and errors the drawer shows. */
const DRAWER_ROWS = 5;

/**
 * No user identified in the range (#989): the SDKs the project's apps run (from what each app's SDK
 * reported), which pick the identify snippet's tabs. An app whose report cannot be read is skipped.
 */
async function loadSdks(project: string, next: string) {
  const api = identity();
  const apps = await read(next, (o) => api.projectApps(project, o));
  const listed = apps === null || apps === 404 ? [] : (apps.apps ?? []);
  const reports = await Promise.all(listed.map((app) => read(next, (o) => api.appReports(app.id, o))));
  const frameworks = reports.flatMap((r) => (r === null || r === 404 ? [] : (r.environments ?? []).map((e) => e.framework)));
  return pickConsumerSdks(frameworks);
}

// Consumers (#596): the users of the API, Traffic's frame (sidebar, filter bar, pinned chart, stats
// strip): new vs returning over time, then Consumers (one row per username, its group beside it),
// Groups and Anonymous tabs; a username opens its drawer (requests, errors, top endpoints).
export default async function ConsumersPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const raw = await searchParams;
  const next = consumersHref(project, parseConsumersQuery(raw));
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  // No range in the URL (#993): the range that covers the project's first data.
  const { params: sp } = await withScopeDefaults(raw, {
    environments: found.project.environments ?? [],
    firstAt: async () => {
      const s = await read(next, (o) => identity().ingestStatus(project, o));
      return s === null || s === 404 ? null : s.first_at;
    },
    ranges: CONSUMER_RANGES,
    fallbackRange: DEFAULT_RANGE,
  });
  const q = parseConsumersQuery(sp);
  const page = parsePage(sp);

  const data = await load(project, q, page, next, released(context, "logs"));

  return (
    <AppShell
      context={context}
      project={project}
      view="consumers"
      menu={<ConsumersMenu project={project} query={q} environments={found.project.environments ?? []} groups={data.groupFacet} statuses={data.statuses} />}
    >
      <ConsumersView project={project} query={q} params={sp} data={data} now={Date.now()} environments={found.project.environments ?? []} />
    </AppShell>
  );
}
