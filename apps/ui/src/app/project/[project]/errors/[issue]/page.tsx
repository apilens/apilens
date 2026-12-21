import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { IssueDetailView } from "@/components/issues/issues";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { issueHref, parseIssuesQuery } from "@/lib/issues";
import type { SearchParams } from "@/lib/pagination";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { resolveTimeZone } from "@/lib/time-zone";
import { loadApps } from "../../incidents/rules/load";

export const metadata: Metadata = { title: "Issue" };

// One Issue: events over time, its events with their stack, request and trace, environments and linked incidents.
export default async function IssuePage({ params, searchParams }: { params: Promise<{ project: string; issue: string }>; searchParams: Promise<SearchParams> }) {
  const { project, issue } = await params;
  const q = parseIssuesQuery(await searchParams);
  const next = issueHref(project, issue, q);
  const context = await getContext(next);
  if (!released(context, "errors")) {
    return <ComingSoonPage project={project} view="errors" title="Errors" blurb="Exceptions grouped into issues, with their stack traces, the requests that raised them and the consumers they hit." />;
  }
  if (!findProject(context, project)) notFound();
  const detail = await read(next, (o) => identity().getIssue(project, issue, { range: q.range, ...(q.env ? { env: q.env } : {}) }, o));
  if (detail === 404) notFound();
  const { apps } = await loadApps(project, next);
  return (
    <AppShell context={context} project={project} view="errors">
      <IssueDetailView project={project} query={q} issue={detail} apps={apps} now={Date.now()} tz={resolveTimeZone(context.user.preferences)} logs={released(context, "logs")} />
    </AppShell>
  );
}
