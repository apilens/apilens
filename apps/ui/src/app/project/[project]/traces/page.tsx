import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { TracesMenu } from "@/components/traces/facets";
import { type TracesFirst, TracesExplorer } from "@/components/traces/explorer";
import { getProjectContext, getSession } from "@/lib/auth/server";
import { can } from "@/lib/capabilities";
import { visibleEnvironments } from "@/lib/environments";
import { identity, isApiError } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { defaultEnv } from "@/lib/scope-defaults";
import { isSessionExpired } from "@/lib/server-session";
import { parseTracesQuery, timelineParams, searchParams as spanSearchParams, tracesHref } from "@/lib/traces";
import { logReadFailure, readTraces } from "@/lib/traces-read";

export const metadata: Metadata = { title: "Traces" };

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * A read's answer: null when the API could not give it, undefined when the session ended since the
 * page's own check. Nothing can redirect once the page is streaming; the browser then asks a route
 * handler, which renews the session or leads to sign-in.
 */
async function read<T>(fn: () => Promise<T>, traceRead?: string): Promise<T | null | undefined> {
  try {
    return await fn();
  } catch (err) {
    if (isSessionExpired(err)) return undefined;
    if (!isApiError(err)) throw err;
    if (traceRead) logReadFailure(traceRead, err);
    return null;
  }
}

// The trace explorer: stored traces by filter, duration or span name, all of it in the URL. The
// page is sent at once with loading rows. Its reads begin here and are not awaited: each streams to
// the browser when it is done, so a slow or failed one holds up no other. From then on the browser
// reads.
export default async function TracesPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const context = await getProjectContext(project);
  const found = findProject(context, project);
  if (!found) notFound();
  const names = found.project.environments ?? [];
  const fallback = defaultEnv(names);
  const q = parseTracesQuery(await searchParams, fallback);
  const session = await getSession();
  const first: TracesFirst = {
    key: tracesHref(project, q),
    id: crypto.randomUUID(),
    ...(q.q
      ? {
          search: read(async () => {
            const { traces, more } = await session.call((o) => identity().spanSearch(project, spanSearchParams(q), o));
            return { traces: traces ?? [], more };
          }, "traces/spans"),
        }
      : {
          list: read(() => readTraces(session, project, q), "traces"),
          chart: read(() => session.call((o) => identity().traceTimeline(project, timelineParams(q), o)), "traces/timeline"),
        }),
  };
  const apps = read(() => session.call((o) => identity().projectApps(project, o))).then((a) => (a ? (a.apps ?? []) : null));
  // Saved views of Traces (surface "traces"): the title's views select. A small read, awaited so the title has them.
  const saved = await read(() => session.call((o) => identity().listSavedViews(project, "traces", o)));
  const environments = read(() => session.call((o) => identity().listEnvironments(project, o))).then((e) => (e ? visibleEnvironments(e.environments ?? []).map((v) => v.name) : null));
  return (
    <AppShell context={context} project={project} view="traces" menu={<TracesMenu project={project} defaultEnvironment={fallback} apps={apps} />}>
      <TracesExplorer project={project} first={first} defaultEnvironment={fallback} knownEnvironments={names} environments={environments}
        apps={apps}
        views={saved ? (saved.views ?? []) : null}
        userId={context.user.id}
        admin={can(context.capabilities, project, "capture.manage")}
      />
    </AppShell>
  );
}
