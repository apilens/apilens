import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { LogsView } from "@/components/logs/logs-view";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { logsHref, logsParams, parseLogsQuery, unfiltered } from "@/lib/logs";
import type { SearchParams } from "@/lib/pagination";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Logs" };

// Logs (ADR 0025): the application logs of a window, newest first. Released by the install
// (sections.logs); until then a Coming soon note.
export default async function LogsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseLogsQuery(await searchParams);
  const next = logsHref(project, q, { cursor: q.cursor });
  const context = await getContext(next);
  if (!released(context, "logs")) {
    return <ComingSoonPage project={project} view="logs" title="Logs" blurb="Search what your app logged, at every level, with the API request each line was written in one click away." />;
  }
  const found = findProject(context, project);
  if (!found) notFound();
  const { cursor: _c, attr: _a, ...window } = logsParams(q);
  const { cursor: _uc, attr: _ua, ...whole } = logsParams(unfiltered(q));
  // Only a search, a level or a condition narrows the window; the range and the zoom do not.
  const narrowed = q.q !== "" || q.level !== "" || q.filters.length > 0;
  const [logs, apps, timeline, all, ...pins] = await Promise.all([
    read(next, (o) => identity().logs(project, { ...logsParams(q), limit: 200 }, o)),
    read(next, (o) => identity().projectApps(project, o)),
    read(next, (o) => identity().logTimeline(project, window, o)),
    // What the matches are out of: the same window, nothing else narrowing it.
    narrowed ? read(next, (o) => identity().logTimeline(project, whole, o)) : Promise.resolve(null),
    // Pinned logs stay on top whatever the filters; one that is gone is left out.
    ...q.pins.map((id) => read(next, (o) => identity().getLog(project, id, o))),
  ]);
  const pinned = pins.flatMap((p) => (p === null || p === 404 || !("log" in p) ? [] : [p.log]));
  const count = (t: typeof all) => (t === null || t === 404 ? null : (t.buckets ?? []).reduce((n, b) => n + b.total, 0));
  return (
    <AppShell context={context} project={project} view="logs">
      <LogsView project={project} query={q} logs={logs === 404 ? null : logs} pinned={pinned} timeline={timeline === null || timeline === 404 ? null : timeline} total={count(all)} environments={found.project.environments ?? []} apps={apps === null || apps === 404 ? [] : (apps.apps ?? [])} />
    </AppShell>
  );
}
