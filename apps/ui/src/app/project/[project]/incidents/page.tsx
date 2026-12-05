import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { IncidentsView } from "@/components/incidents/incident-list";
import { incidentView } from "@/lib/incidents";
import { IncidentsMenu } from "@/components/shell/section-menu";
import { getContext } from "@/lib/auth/server";
import { incidentsHref } from "@/lib/alerts";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { resolveTimeZone } from "@/lib/time-zone";
import { identity } from "@/lib/identity";

export const metadata: Metadata = { title: "Incidents" };

/** The most Incidents one page lists; the API's cursor is not followed yet. */
const PAGE_SIZE = 100;

// Incidents: the project's Incidents, once this install has released the section (sections.incidents);
// until then the section shows a Coming soon note. Incidents are recorded either way.
export default async function IncidentsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { project } = await params;
  const { app, view: rawView, env: rawEnv } = await searchParams;
  const onlyApp = typeof app === "string" && app ? app : undefined;
  const view = incidentView(rawView);
  const env = typeof rawEnv === "string" ? rawEnv : "";
  const next = incidentsHref(project);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  if (!released(context, "incidents")) {
    return <ComingSoonPage project={project} view="incidents" title="Incidents" blurb="Alert rules on your error rate, latency and traffic, and the incidents they open, with who was affected and when it recovered." />;
  }
  const list = await read(next, (o) => identity().listIncidents(project, { ...(onlyApp ? { app: onlyApp } : {}), ...(env ? { environment: env } : {}), limit: PAGE_SIZE }, o));
  if (list === 404) notFound();
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />}>
      <IncidentsView project={project} incidents={list === null ? null : (list.incidents ?? [])} view={view} env={env} environments={found.project.environments ?? []} ingestDegraded={list?.ingest_degraded ?? false} now={Date.now()} tz={resolveTimeZone(context.user.preferences)} />
    </AppShell>
  );
}
