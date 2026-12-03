import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { RuleEditor } from "@/components/alerts/rule-editor";
import { IncidentsMenu } from "@/components/shell/section-menu";
import { newRuleHref, rulesHref } from "@/lib/alerts";
import { getContext } from "@/lib/auth/server";
import { findProject, released } from "@/lib/scope";
import { loadEditorData } from "../load";

export const metadata: Metadata = { title: "New alert rule" };

// A new alert rule (#610).
export default async function NewRulePage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const next = newRuleHref(project);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found || !released(context, "incidents")) notFound();
  const data = await loadEditorData(project, found.project.environments ?? [], next);
  return (
    <AppShell context={context} project={project} view="incidents" menu={<IncidentsMenu project={project} />} trail={[{ label: "Alert rules", href: rulesHref(project) }, { label: "New rule" }]}>
      <RuleEditor project={project} rule={null} {...data} />
    </AppShell>
  );
}
