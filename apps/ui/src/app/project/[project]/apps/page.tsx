import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppsView } from "@/components/apps/apps";
import { AppsMenu } from "@/components/apps/apps-menu";
import { appFacets, appListRow, appsHref, filterAppRows, parseAppsQuery, sortAppRows } from "@/lib/apps-list";
import { getContext, getSession } from "@/lib/auth/server";
import { type AppsTraffic, type CallOptions, type ManagedApp, identity, isApiError } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import { resolveTimeZone } from "@/lib/time-zone";

export const metadata: Metadata = { title: "Apps" };

type SearchParams = Record<string, string | string[] | undefined>;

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

// Apps list (Figma 5.15 "Apps list · step 1"): every app of the project from two reads, the apps'
// lifecycle (`GET /projects/{slug}/apps`: new, archived, merged, deleted) and their last hour
// (`GET /traffic/apps`: requests per minute, reporting, live instances and releases, SDKs, today's
// refused and dropped records). Filters live in the URL (`?env=&status=&sdk=&q=&archived=`).
export default async function AppsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseAppsQuery(await searchParams);
  const next = appsHref(project, q);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();

  const [managed, traffic] = await Promise.all([
    read<{ apps: ManagedApp[] | null }>(next, (o) => identity().listManagedApps(project, o)),
    read<AppsTraffic>(next, (o) => identity().appsTraffic(project, { range: "1h", env: q.env || undefined }, o)),
  ]);
  const now = Date.now();
  const tz = resolveTimeZone(context.user.preferences);
  const all = managed ? (managed.apps ?? []) : null;
  const byId = new Map((traffic?.apps ?? []).map((a) => [a.app_id, a]));
  const rows = all ? sortAppRows(all.filter((a) => a.state === "active").map((a) => appListRow(a, byId.get(a.id), now, tz))) : null;
  const facets = rows ? appFacets(rows, q) : null;

  return (
    <AppShell context={context} project={project} view="apps" menu={<AppsMenu project={project} query={q} status={facets?.status ?? null} sdk={facets?.sdk ?? null} />}>
      <AppsView
        project={project}
        query={q}
        rows={rows}
        shown={rows ? filterAppRows(rows, q) : []}
        inactive={(all ?? []).filter((a) => a.state !== "active")}
        environments={facets?.env ?? null}
        tz={tz}
      />
    </AppShell>
  );
}
