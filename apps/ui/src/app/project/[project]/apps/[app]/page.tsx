import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppDetailView } from "@/components/apps/app-detail";
import { EnvMemory } from "@/components/env-memory";
import { appState, appsHref } from "@/lib/apps";
import { type AppStatus, type EndpointTraffic, type TrafficTimeseries, identity } from "@/lib/identity";
import { resolveTimeZone } from "@/lib/time-zone";
import { ENDPOINTS_LIMIT } from "@/lib/traffic";
import { loadApps } from "../load";

type Params = Promise<{ project: string; app: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  return { title: decodeURIComponent((await params).app) };
}

export default async function AppPage({ params, searchParams }: { params: Params; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { project, app: segment } = await params;
  const slug = decodeURIComponent(segment);
  const { read, context, environments, envExplicit, q, window, traffic, envCounts } = await loadApps(project, await searchParams, slug);
  const app = (traffic?.apps ?? []).find((a) => a.slug === slug) ?? null;
  // A list that was read without the app is a 404; an unreadable one still renders the page's error.
  if (traffic && !app) notFound();
  const now = Date.now();
  const state = app ? appState(app, q.env, now) : null;
  const gone = state?.kind === "silent" || state?.kind === "stale";
  const [endpoints, series, status] = app
    ? await Promise.all([
        read<{ endpoints: EndpointTraffic[] | null }>((o) => identity().listEndpoints(project, { range: q.range, env: q.env, app: app.app_id, ...window, limit: ENDPOINTS_LIMIT }, o)),
        read<TrafficTimeseries>((o) => identity().trafficTimeseries(project, { range: q.range, env: q.env, app: app.app_id, ...window }, o)),
        gone ? read<AppStatus>((o) => identity().appHealthStatus(project, app.app_id, o)) : null,
      ])
    : [null, null, null];
  return (
    <AppShell context={context} project={project} view="apps" trail={[{ label: "Apps", href: appsHref(project, q) }, { label: app?.name ?? slug }]}>
      <EnvMemory project={project} env={q.env} explicit={envExplicit} environments={environments} />
      <AppDetailView
        project={project}
        slug={slug}
        query={q}
        app={app}
        state={state}
        bucketSeconds={traffic?.bucket_seconds ?? 0}
        series={series ? (series.points ?? []) : null}
        endpoints={endpoints ? (endpoints.endpoints ?? []) : null}
        instance={(status?.instances ?? []).find((i) => !q.env || i.environment === q.env) ?? null}
        envCounts={envCounts}
        now={now}
        tz={resolveTimeZone(context.user.preferences)}
      />
    </AppShell>
  );
}
