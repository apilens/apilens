import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { RuleEditor } from "@/components/alerts/rule-editor";
import { ErrorState } from "@/components/states";
import { IncidentsMenu } from "@/components/shell/section-menu";
import { ruleHref, rulesHref } from "@/lib/alerts";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { loadEditorData } from "../load";

export const metadata: Metadata = { title: "Alert rule" };

/** The most Incidents a rule's page lists. */
const INCIDENTS_SHOWN = 10;

// One alert rule in the editor (#610), with the Incidents it opened. A rule that is gone (404, or
// an id the API refuses with 422) answers 404.
export default async function RulePage({ params }: { params: Promise<{ project: string; id: string }> }) {
  const { project, id } = await params;
  const next = ruleHref(project, id);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found || !released(context, "incidents")) notFound();
  const [rule, data, incidents] = await Promise.all([
    read(next, (o) => identity().getAlertRule(project, id, o)),
    loadEditorData(project, found.project.environments ?? [], next),
    read(next, (o) => identity().listIncidents(project, { rule: id, limit: INCIDENTS_SHOWN }, o)),
  ]);
  if (rule === 404) notFound();
  const trail = [{ label: "Alert rules", href: rulesHref(project) }, { label: rule?.name ?? "Rule" }];
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />} trail={trail}>
      {rule === null ? (
        <div className="page al">
          <ErrorState text="We couldn’t load this alert rule just now." href={next} />
        </div>
      ) : (
        <RuleEditor key={rule.updated_at} project={project} rule={rule} {...data} incidents={incidents === null || incidents === 404 ? null : (incidents.incidents ?? [])} />
      )}
    </AppShell>
  );
}
