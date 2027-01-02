import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { type DependenciesFirst, DependenciesView } from "@/components/dependencies/dependencies";
import { DependenciesMenu } from "@/components/dependencies/facets";
import { getProjectContext, getSession } from "@/lib/auth/server";
import { can } from "@/lib/capabilities";
import { dependenciesHref, isGrouped, parseDependenciesQuery } from "@/lib/dependencies";
import { readCalls, readDependencies, readSummary, readTimeseries } from "@/lib/dependencies-read";
import { visibleEnvironments } from "@/lib/environments";
import { identity } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { defaultEnv } from "@/lib/scope-defaults";
import { streamedRead } from "@/lib/traces-read";

export const metadata: Metadata = { title: "Dependencies" };

type SearchParams = Record<string, string | string[] | undefined>;

// What the project's requests call and wait for, with the request time over the range and stored
// example calls of one dependency, all of it in the URL; the sidebar (the shell's menu) holds the
// time range and the facets, and reads its own counts. The page is sent at once with loading rows. Its reads begin here and are not
// awaited: each streams to the browser when it is done, so a slow or failed one holds up no other.
// From then on the browser reads.
export default async function DependenciesPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const context = await getProjectContext(project);
  const found = findProject(context, project);
  if (!found) notFound();
  const names = found.project.environments ?? [];
  const fallback = defaultEnv(names);
  const q = parseDependenciesQuery(await searchParams, fallback);
  const { open } = q;
  const session = await getSession();
  const first: DependenciesFirst = {
    key: dependenciesHref(project, q),
    id: crypto.randomUUID(),
    table: streamedRead(() => readDependencies(session, project, q), "dependencies"),
    timeseries: streamedRead(() => readTimeseries(session, project, q), "dependencies/timeseries"),
    ...(q.dep ? { summary: streamedRead(() => readSummary(session, project, q), "dependencies/summary") } : {}),
    ...(open && !isGrouped(open) ? { calls: streamedRead(() => readCalls(session, project, { ...q, open }), "dependencies/calls") } : {}),
  };
  const apps = streamedRead(() => session.call((o) => identity().projectApps(project, o))).then((a) => (a ? (a.apps ?? []) : null));
  const environments = streamedRead(() => session.call((o) => identity().listEnvironments(project, o))).then((e) => (e ? visibleEnvironments(e.environments ?? []).map((v) => v.name) : null));
  // Saved views of Dependencies (surface "dependencies"): the title's views select. A small read, awaited so the title has them.
  const saved = await streamedRead(() => session.call((o) => identity().listSavedViews(project, "dependencies", o)));
  return (
    <AppShell context={context} project={project} view="dependencies" menu={<DependenciesMenu project={project} defaultEnvironment={fallback} apps={apps} />}>
      <DependenciesView
        project={project}
        first={first}
        defaultEnvironment={fallback}
        knownEnvironments={names}
        environments={environments}
        apps={apps}
        views={saved ? (saved.views ?? []) : null}
        userId={context.user.id}
        admin={can(context.capabilities, project, "capture.manage")}
      />
    </AppShell>
  );
}
