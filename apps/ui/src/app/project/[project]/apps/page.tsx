import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppsView } from "@/components/apps/apps";
import { appListRow, appsHref, parseAppsQuery, sortAppRows } from "@/lib/apps-list";
import { getContext, getSession } from "@/lib/auth/server";
import { type AppEnvironmentReport, type AppReports, type AppsTraffic, type CallOptions, type ManagedApp, identity, isApiError } from "@/lib/identity";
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

// Apps list (Figma 5.15 "Apps list · redesign"): the apps' lifecycle (`GET /projects/{slug}/apps`),
// their last hour (`GET /traffic/apps`: reporting, live instances, releases, SDKs, today's refused and
// dropped records) and what each active app's SDKs reported at startup (`GET /apps/{id}/metadata`:
// the framework behind its logo and stack line). `?env=` narrows to one environment, `?archived=1`
// opens the archived and merged apps.
export default async function AppsPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseAppsQuery(await searchParams);
  const next = appsHref(project, { env: q.env, archived: q.archived });
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();

  const [managed, traffic] = await Promise.all([
    read<{ apps: ManagedApp[] | null }>(next, (o) => identity().listManagedApps(project, o)),
    read<AppsTraffic>(next, (o) => identity().appsTraffic(project, { range: "1h" }, o)),
  ]);
  const all = managed ? (managed.apps ?? []) : null;
  const active = (all ?? []).filter((a) => a.state === "active");
  const reads = await Promise.all(active.map((a) => read<AppReports>(next, (o) => identity().appReports(a.id, o))));
  const reports = new Map<string, AppEnvironmentReport[]>();
  active.forEach((a, i) => {
    const r = reads[i];
    if (r) reports.set(a.id, r.environments ?? []);
  });

  const now = Date.now();
  const tz = resolveTimeZone(context.user.preferences);
  const byId = new Map((traffic?.apps ?? []).map((a) => [a.app_id, a]));
  const rows = all ? sortAppRows(active.map((a) => appListRow(a, byId.get(a.id), now, tz))) : null;
  const environments = [...new Set((rows ?? []).flatMap((r) => r.environments))].sort((a, b) => (a === "production" ? -1 : b === "production" ? 1 : a.localeCompare(b)));

  return (
    <AppShell context={context} project={project} view="apps">
      <AppsView
        project={project}
        projectName={found.project.name}
        env={q.env}
        environments={environments}
        rows={rows}
        reports={reports}
        inactive={(all ?? []).filter((a) => a.state !== "active")}
        archivedOpen={q.archived}
        trafficFailed={traffic === null}
        now={now}
        tz={tz}
      />
    </AppShell>
  );
}
