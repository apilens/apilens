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
import { type TraceRows, parseTracesQuery, timelineParams, tracesHref } from "@/lib/traces";
import { logReadFailure, readTraces } from "@/lib/traces-read";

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
/**
 * The Traces page and the Spans page: one explorer, one row per trace or one per stored span (the
 * Spans view reads its own rows in the browser, so only the trace view's first reads start here).
 */
export async function tracesPage({ project }: { project: string }, search: SearchParams, rows: TraceRows) {
  const context = await getProjectContext(project);
  const found = findProject(context, project);
  if (!found) notFound();
  const names = found.project.environments ?? [];
  const fallback = defaultEnv(names);
  // Span-name search is gone from the page; an old link's `q` is not read.
  const q = { ...parseTracesQuery(search, fallback, rows), q: "" };
  const session = await getSession();
  const first: TracesFirst = {
    key: tracesHref(project, q),
    id: crypto.randomUUID(),
    ...(rows === "traces"
      ? {
          list: read(() => readTraces(session, project, q), "traces"),
          chart: read(() => session.call((o) => identity().traceTimeline(project, timelineParams(q), o)), "traces/timeline"),
        }
      : {}),
  };
  const apps = read(() => session.call((o) => identity().projectApps(project, o))).then((a) => (a ? (a.apps ?? []) : null));
  // Saved views of Traces (surface "traces"): the title's views select. A small read, awaited so the title has them.
  const saved = await read(() => session.call((o) => identity().listSavedViews(project, "traces", o)));
  const environments = read(() => session.call((o) => identity().listEnvironments(project, o))).then((e) => (e ? visibleEnvironments(e.environments ?? []).map((v) => v.name) : null));
  return (
    <AppShell context={context} project={project} view="traces" menu={<TracesMenu project={project} defaultEnvironment={fallback} apps={apps} rows={rows} />}>
      <TracesExplorer project={project} first={first} defaultEnvironment={fallback} knownEnvironments={names} environments={environments}
        apps={apps}
        views={saved ? (saved.views ?? []) : null}
        userId={context.user.id}
        admin={can(context.capabilities, project, "capture.manage")}
        rows={rows}
      />
    </AppShell>
  );
}
