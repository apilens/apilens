import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { type DependenciesFirst, DependenciesView } from "@/components/dependencies/dependencies";
import { getProjectContext, getSession } from "@/lib/auth/server";
import { dependenciesHref, isGrouped, parseDependenciesQuery } from "@/lib/dependencies";
import { readCalls, readDependencies, readSummary } from "@/lib/dependencies-read";
import { visibleEnvironments } from "@/lib/environments";
import { identity, isApiError } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { defaultEnv } from "@/lib/scope-defaults";
import { isSessionExpired } from "@/lib/server-session";
import { logReadFailure } from "@/lib/traces-read";

export const metadata: Metadata = { title: "Dependencies" };

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * A read's answer: null when the API could not give it, undefined when the session ended since the
 * page's own check. Nothing can redirect once the page is streaming; the browser then asks a route
 * handler, which renews the session or leads to sign-in.
 */
async function read<T>(fn: () => Promise<T>, name?: string): Promise<T | null | undefined> {
  try {
    return await fn();
  } catch (err) {
    if (isSessionExpired(err)) return undefined;
    if (!isApiError(err)) throw err;
    if (name) logReadFailure(name, err);
    return null;
  }
}

// What the project's requests call and wait for, with stored example calls of one dependency, all of
// it in the URL. The page is sent at once with loading rows. Its reads begin here and are not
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
    table: read(() => readDependencies(session, project, q), "dependencies"),
    ...(q.dep ? { summary: read(() => readSummary(session, project, q), "dependencies/summary") } : {}),
    ...(open && !isGrouped(open) ? { calls: read(() => readCalls(session, project, { ...q, open }), "dependencies/calls") } : {}),
  };
  const apps = read(() => session.call((o) => identity().projectApps(project, o))).then((a) => (a ? (a.apps ?? []) : null));
  const environments = read(() => session.call((o) => identity().listEnvironments(project, o))).then((e) => (e ? visibleEnvironments(e.environments ?? []).map((v) => v.name) : null));
  return (
    <AppShell context={context} project={project} view="dependencies">
      <DependenciesView project={project} first={first} defaultEnvironment={fallback} knownEnvironments={names} environments={environments} apps={apps} />
    </AppShell>
  );
}
