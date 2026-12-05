import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { IssuesView } from "@/components/issues/issue-stream";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { issuesHref, parseIssuesQuery } from "@/lib/issues";
import { findProject, released } from "@/lib/scope";
import type { SearchParams } from "@/lib/pagination";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Errors" };

// Errors: Issues, exceptions grouped by Fingerprint, once the install has released the section
// (sections.errors); until then a Coming soon note.
export default async function ErrorsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseIssuesQuery(await searchParams);
  const next = issuesHref(project, q);
  const context = await getContext(next);
  if (!released(context, "errors")) {
    return <ComingSoonPage project={project} view="errors" title="Errors" blurb="Exceptions grouped into issues, with their stack traces, the requests that raised them and the consumers they hit." />;
  }
  const found = findProject(context, project);
  if (!found) notFound();
  const list = await read(next, (o) => identity().listIssues(project, { range: q.range, ...(q.env ? { env: q.env } : {}), ...(q.status ? { status: q.status } : {}), ...(q.source ? { source: q.source } : {}), sort: q.sort }, o));
  return (
    <AppShell context={context} project={project} view="errors">
      <IssuesView project={project} query={q} list={list === 404 ? null : list} environments={found.project.environments ?? []} now={Date.now()} />
    </AppShell>
  );
}
