import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ErrorState } from "@/components/states";
import { IncidentView } from "@/components/incidents/incidents";
import { IncidentsMenu } from "@/components/shell/section-menu";
import { getContext } from "@/lib/auth/server";
import { can } from "@/lib/capabilities";
import { incidentHref, incidentsHref } from "@/lib/alerts";
import { identity } from "@/lib/identity";
import { incidentRef } from "@/lib/incidents";
import { findProject, released } from "@/lib/scope";
import { loadApps } from "../rules/load";
import { read } from "@/lib/server-read";
import { resolveTimeZone } from "@/lib/time-zone";

export const metadata: Metadata = { title: "Incident" };

// One Incident with its Alerts and Timeline; 404 until this install has released Incidents
// (sections.incidents), for a number the project has no Incident for, and for a project the user
// cannot see.
export default async function IncidentPage({ params }: { params: Promise<{ project: string; ref: string }> }) {
  const { project, ref: segment } = await params;
  const ref = incidentRef(segment);
  const next = ref === null ? incidentsHref(project) : incidentHref(project, ref);
  const context = await getContext(next);
  if (ref === null || !findProject(context, project) || !released(context, "incidents")) notFound();
  const incident = await read(next, (o) => identity().getIncident(project, ref, o));
  if (incident === 404) notFound();
  const impact = incident === null ? null : await read(next, (o) => identity().getIncidentImpact(project, ref, o));
  const breakdowns = incident === null ? null : await read(next, (o) => identity().getIncidentBreakdowns(project, ref, o));
  const evidence = incident === null ? null : await read(next, (o) => identity().getIncidentEvidence(project, ref, o));
  const { apps } = await loadApps(project, next);
  const members = can(context.capabilities, project, "incidents.respond") ? await read(next, (o) => identity().incidentAssignees(project, o)) : null;
  const assignees = members === null || members === 404 ? null : (members.members ?? []);
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />} trail={[{ label: "Incidents", href: incidentsHref(project) }, { label: `INC-${ref}`, mono: true }]}>
      {incident === null ? (
        <div className="page">
          <ErrorState text="We couldn’t load this incident just now." href={next} />
        </div>
      ) : (
        <IncidentView project={project} incident={incident} impact={impact === 404 ? null : impact} breakdowns={breakdowns === 404 ? null : breakdowns} evidence={evidence === 404 ? null : evidence} apps={apps} assignees={assignees} now={Date.now()} tz={resolveTimeZone(context.user.preferences)} logs={released(context, "logs")} />
      )}
    </AppShell>
  );
}
