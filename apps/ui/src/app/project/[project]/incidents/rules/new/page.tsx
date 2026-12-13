import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { RuleEditor } from "@/components/alerts/rule-editor";
import { IncidentsMenu } from "@/components/shell/section-menu";
import { newRuleHref, rulesHref, startMetric } from "@/lib/alerts";
import { getContext } from "@/lib/auth/server";
import { findProject, released } from "@/lib/scope";
import { loadEditorData } from "../load";

export const metadata: Metadata = { title: "New alert rule" };

// A new alert rule (#610).
export default async function NewRulePage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { project } = await params;
  // A link may name the metric the rule starts from (the Logs page's "Alert on error logs").
  const metric = startMetric((await searchParams).metric);
  const next = newRuleHref(project, metric ?? undefined);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found || !released(context, "incidents")) notFound();
  const data = await loadEditorData(project, found.project.environments ?? [], next);
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />} trail={[{ label: "Alert rules", href: rulesHref(project) }, { label: "New rule" }]}>
      <RuleEditor project={project} rule={null} startMetric={metric} {...data} />
    </AppShell>
  );
}
