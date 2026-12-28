import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AppShell } from "@/components/app-shell";
import { type TracesFirst, TracesExplorer } from "@/components/traces/explorer";
import { TracesLoading } from "@/components/traces/loading";
import { getContext, getSession } from "@/lib/auth/server";
import { visibleEnvironments } from "@/lib/environments";
import { identity, isApiError } from "@/lib/identity";
import { PATH_HEADER, returnPath } from "@/lib/project-redirect";
import { findProject } from "@/lib/scope";
import { defaultEnv } from "@/lib/scope-defaults";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import { type TracesQuery, histogramParams, parseTracesQuery, searchParams as spanSearchParams, tracesHref } from "@/lib/traces";
import { logReadFailure, readTraces } from "@/lib/traces-read";

export const metadata: Metadata = { title: "Traces" };

type SearchParams = Record<string, string | string[] | undefined>;

// The trace explorer: stored traces by filter, duration or span name, all of it in the URL. The
// frame, filters and loading rows are sent at once; the first answers follow inside the boundary,
// and from then on the browser reads. (No `loading.tsx` here: it would also cover the trace page.)
export default async function TracesPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  // The project layout passes the same address, so both share one context read.
  const back = returnPath((await headers()).get(PATH_HEADER), project);
  const context = await getContext(back);
  const found = findProject(context, project);
  if (!found) notFound();
  const names = found.project.environments ?? [];
  const fallback = defaultEnv(names);
  const q = parseTracesQuery(await searchParams, fallback);
  return (
    <AppShell context={context} project={project} view="traces">
      <Suspense fallback={<TracesLoading project={project} query={q} />}>
        <FirstView project={project} query={q} names={names} fallback={fallback} back={back} />
      </Suspense>
    </AppShell>
  );
}

/** Reads the view together with the names of the two selects; each read can fail alone. */
async function FirstView({ project, query: q, names, fallback, back }: { project: string; query: TracesQuery; names: string[]; fallback: string; back: string }) {
  const session = await getSession();
  const read = async <T,>(fn: () => Promise<T>, traceRead?: string): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(back);
      if (!isApiError(err)) throw err;
      if (traceRead) logReadFailure(traceRead, err);
      return null;
    }
  };
  const [list, chart, search, apps, envs] = await Promise.all([
    q.q ? undefined : read(() => readTraces(session, project, q), "traces"),
    q.q ? undefined : read(() => session.call((o) => identity().traceHistogram(project, histogramParams(q), o)), "traces/histogram"),
    q.q ? read(() => session.call((o) => identity().spanSearch(project, spanSearchParams(q), o)), "traces/spans") : undefined,
    read(() => session.call((o) => identity().projectApps(project, o))),
    read(() => session.call((o) => identity().listEnvironments(project, o))),
  ]);
  const first: TracesFirst = { key: tracesHref(project, q), id: crypto.randomUUID(), list, chart, search: search && { traces: search.traces ?? [], more: search.more } };
  return (
    <TracesExplorer
      project={project}
      first={first}
      defaultEnvironment={fallback}
      knownEnvironments={names}
      environments={envs ? visibleEnvironments(envs.environments ?? []).map((e) => e.name) : names}
      apps={apps && (apps.apps ?? [])}
    />
  );
}
