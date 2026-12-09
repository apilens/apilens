import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { RumVitalsView } from "@/components/rum/vitals";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { parseRumQuery, rumHref } from "@/lib/rum";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Web vitals" };

// Web vitals (ADR 0019): what people saw in the browser app, per view, once the install has
// released the section (sections.rum); until then a Coming soon note.
export default async function RumPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseRumQuery(await searchParams);
  const next = rumHref(project, q);
  const context = await getContext(next);
  if (!released(context, "rum")) {
    return <ComingSoonPage project={project} view="rum" title="Web vitals" blurb="What people see in your browser app: how fast each page loads and reacts, per view, from the browser SDK." />;
  }
  const found = findProject(context, project);
  if (!found) notFound();
  const vitals = await read(next, (o) => identity().rumVitals(project, { range: q.range, ...(q.env ? { env: q.env } : {}) }, o));
  return (
    <AppShell context={context} project={project} view="rum">
      <RumVitalsView project={project} query={q} vitals={vitals === 404 ? null : vitals} environments={found.project.environments ?? []} />
    </AppShell>
  );
}
