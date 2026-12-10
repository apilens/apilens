import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { RulesView } from "@/components/alerts/rules";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { IncidentsMenu } from "@/components/shell/section-menu";
import { rulesHref } from "@/lib/alerts";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { appNames, loadApps } from "./load";

export const metadata: Metadata = { title: "Alert rules" };

/** The most rules whose newest Incident the list reads. */
const LAST_INCIDENT_READS = 50;

// Alert rules (#610): the project's rules with their latest evaluation, once this install has
// released Incidents (sections.incidents); until then the section shows a Coming soon note.
export default async function RulesPage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const next = rulesHref(project);
  const context = await getContext(next);
  if (!findProject(context, project)) notFound();
  if (!released(context, "incidents")) {
    return <ComingSoonPage project={project} view="incidents" title="Incidents" blurb="Alert rules on your error rate, latency and traffic, and the incidents they open, with who was affected and when it recovered." />;
  }
  const [rules, channels, { apps }] = await Promise.all([
    read(next, (o) => identity().listAlertRules(project, o)),
    read(next, (o) => identity().listChannels(project, o)),
    loadApps(project, next),
  ]);
  if (rules === 404) notFound();
  const list = rules === null ? null : (rules.rules ?? []);
  // The newest Incident of each rule (one read per rule, at most one page of them) and the built-in
  // Detectors, so the list shows every monitor with what it last caught.
  const [lastIncidents, detectors] = await Promise.all([
    Promise.all((list ?? []).slice(0, LAST_INCIDENT_READS).map((r) => read(next, (o) => identity().listIncidents(project, { rule: r.id, limit: 1 }, o)).then((l) => [r.id, l === null || l === 404 ? null : ((l.incidents ?? [])[0] ?? null)] as const))),
    released(context, "detectors") ? read(next, (o) => identity().listDetectors(project, o)) : Promise.resolve(null),
  ]);
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />}>
      <RulesView
        project={project}
        rules={list}
        lastIncidents={Object.fromEntries(lastIncidents)}
        detectors={detectors === null || detectors === 404 ? null : (detectors.detectors ?? [])}
        apps={appNames(apps)}
        channels={Object.fromEntries(((channels === null || channels === 404 ? null : channels.channels) ?? []).map((c) => [c.id, c.name]))}
      />
    </AppShell>
  );
}
