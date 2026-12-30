import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { AppsView } from "@/components/apps/apps";
import { AppsMenu } from "@/components/apps/menu";
import { EnvMemory } from "@/components/env-memory";
import { appFacets, appRows, parseLayout } from "@/lib/apps";
import { loadApps } from "./load";

export const metadata: Metadata = { title: "Apps" };

export default async function AppsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { project } = await params;
  const { context, environments, envExplicit, q, traffic, envCounts } = await loadApps(project, await searchParams);
  const layout = parseLayout(context.user.preferences?.apps_layout);
  const rows = traffic ? appRows(traffic.apps ?? [], q.env, Date.now()) : null;
  const facets = rows?.length ? appFacets(rows, q) : null;
  return (
    <AppShell context={context} project={project} view="apps" menu={facets ? <AppsMenu project={project} query={q} facets={facets} /> : undefined}>
      <EnvMemory project={project} env={q.env} explicit={envExplicit} environments={environments} />
      <AppsView project={project} query={q} layout={layout} rows={rows} facets={facets} envCounts={envCounts} />
    </AppShell>
  );
}
