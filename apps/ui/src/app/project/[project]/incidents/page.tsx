import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { IncidentsView } from "@/components/incidents/incidents";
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
export default async function IncidentsPage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const next = incidentsHref(project);
  const context = await getContext(next);
  if (!findProject(context, project)) notFound();
  if (!released(context, "incidents")) {
    return <ComingSoonPage project={project} view="incidents" title="Incidents" blurb="Alert rules on your error rate, latency and traffic, and the incidents they open, with who was affected and when it recovered." />;
  }
  const list = await read(next, (o) => identity().listIncidents(project, { limit: PAGE_SIZE }, o));
  if (list === 404) notFound();
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />}>
      <IncidentsView project={project} incidents={list === null ? null : (list.incidents ?? [])} ingestDegraded={list?.ingest_degraded ?? false} now={Date.now()} tz={resolveTimeZone(context.user.preferences)} />
    </AppShell>
  );
}
