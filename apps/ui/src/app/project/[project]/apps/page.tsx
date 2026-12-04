import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppsView } from "@/components/apps/apps";
import { APPS_PAGE, REJECTION_DAYS, cardApps } from "@/lib/app-manage";
import { appsHref } from "@/lib/apps";
import { appRow, parseAppsQuery, searchApps, sortApps } from "@/lib/apps-list";
import { getContext, getSession } from "@/lib/auth/server";
import {
  type AppRejections,
  type AppsTraffic,
  type CallOptions,
  type ManagedApp,
  type ProjectApps,
  identity,
  isApiError,
} from "@/lib/identity";
import { type SearchParams, pageRedirect, parsePage, slicePage } from "@/lib/pagination";
import { findProject, released } from "@/lib/scope";
import { resolveTimeZone } from "@/lib/time-zone";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: "Apps" };

/** One read as the signed-in user: the answer, or null when the API could not answer. */
async function read<T>(next: string, fn: (o: CallOptions & { accessToken: string }) => Promise<T>): Promise<T | null> {
  const session = await getSession();
  try {
    return await session.call(fn);
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return null;
    throw err;
  }
}

// Apps overview (#591): every active app of the project from one read (`GET /traffic/apps`:
// totals, the window before, a sparkline and the reporting state per app), searched, sorted and
// paged across all of them in the URL (`?range=&env=&q=&sort=&dir=&view=&page=&per=`). Apps come
// from the SDK, so the page also reads the managed list (`GET /projects/{slug}/apps`: origin, new,
// archived, merged, deleted) and the records rejected for app names over the last days.
export default async function AppsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const query = await searchParams;
  const next = appsHref(project);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  const q = parseAppsQuery(query);

  const [traffic, listed, managedList, rejections] = await Promise.all([
    read<AppsTraffic>(next, (o) => identity().appsTraffic(project, { range: q.range, env: q.env || undefined }, o)),
    read<ProjectApps>(next, (o) => identity().projectApps(project, o)),
    read<{ apps: ManagedApp[] | null }>(next, (o) => identity().listManagedApps(project, o)),
    read<AppRejections>(next, (o) => identity().appRejections(project, REJECTION_DAYS, o)),
  ]);
  const managed = managedList ? (managedList.apps ?? []) : null;
  // The active apps: the managed list's when it was read (archived and merged apps stay out).
  const active = cardApps(managed, listed ? (listed.apps ?? []) : null);
  const keep = active ? new Set(active.map((a) => a.id)) : null;
  const all = traffic ? (traffic.apps ?? []).filter((a) => !keep || keep.has(a.app_id)).map((a) => appRow(a, released(context, "incidents"))) : null;
  const rows = all ? sortApps(searchApps(all, q.q), q.sort, q.dir) : null;

  // A page past the end (apps archived or merged away, or a hand-edited URL) lands on the last page.
  if (rows) {
    const fix = pageRedirect(next, query, rows.length, APPS_PAGE);
    if (fix) redirect(fix);
  }
  const shown = rows ? slicePage(rows, parsePage(query, APPS_PAGE)).rows : [];

  return (
    <AppShell context={context} project={project} view="apps">
      <AppsView
        project={project}
        projectName={found.project.name}
        query={q}
        environments={found.project.environments ?? []}
        rows={rows}
        shown={shown}
        all={all ?? []}
        managed={managed}
        rejections={rejections}
        params={query}
        now={Date.now()}
        tz={resolveTimeZone(context.user.preferences)}
      />
    </AppShell>
  );
}
