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
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />}>
      <RulesView
        project={project}
        rules={rules === null ? null : (rules.rules ?? [])}
        apps={appNames(apps)}
        channels={Object.fromEntries(((channels === null || channels === 404 ? null : channels.channels) ?? []).map((c) => [c.id, c.name]))}
      />
    </AppShell>
  );
}
