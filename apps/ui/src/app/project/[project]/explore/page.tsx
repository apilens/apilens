import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ExploreMenu, ExploreView } from "@/components/explore/explore";
import { SetupReminder } from "@/components/onboarding/setup-reminder";
import { getContext, getSession } from "@/lib/auth/server";
import { can } from "@/lib/capabilities";
import { PAGE_SIZE, apiQuery, bucketFor, exploreUrl, hasLegacy, readExploreUrl } from "@/lib/explore-query";
import { type Environment, type NamedApp, type RequestRow, type RequestTimeline, type SavedView, identity, isApiError } from "@/lib/identity";
import { VIEW_PARAM, viewParam } from "@/lib/explore-views";
import { LATER_PARAM, LATER_VALUE, withSetupReminder } from "@/lib/install";
import { findProject } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: "Explore" };

type SearchParams = Record<string, string | string[] | undefined>;

// Explore (#585, revamped after Supabase Unified Logs in #1052): the request log, newest first, read
// here once and then paged and polled by the browser. The whole view is in the URL: the range or
// window, the conditions (`?filter=field:op:value`) and the open request (`?id=`). An older link
// (`?status=4xx&app=…`, from other pages and saved bookmarks) is rewritten to that scheme once,
// here, so every link into Explore keeps working.
export default async function ExplorePage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const sp = await searchParams;
  const q = readExploreUrl(sp);
  const later = sp[LATER_PARAM] === LATER_VALUE;
  const next = exploreUrl(project, q);
  if (hasLegacy(sp)) redirect(later ? withSetupReminder(next) : next);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();

  const session = await getSession();
  const now = Date.now();
  const api = apiQuery(q, now);
  let rows: RequestRow[] | null = null;
  let cursor = "";
  let timeline: RequestTimeline | null = null;
  let apps: NamedApp[] | null = null;
  let views: SavedView[] | null = null;
  let environments: Environment[] | null = null;
  // The log, the chart, the project's apps (#975, the App facet and column), the saved views and
  // the environment settings (the Environment select's order, #816) are read together; each can
  // fail without the others.
  // The project itself is read for its repository link: a GitHub one links releases and commits.
  const [log, chart, appList, viewList, envList, detail] = await Promise.allSettled([
    session.call((o) => identity().listRequests(project, { ...api, limit: PAGE_SIZE }, o)),
    session.call((o) => identity().requestTimeline(project, { ...api, bucket: bucketFor(q, now) }, o)),
    session.call((o) => identity().projectApps(project, o)),
    session.call((o) => identity().listSavedViews(project, "explore", o)),
    session.call((o) => identity().listEnvironments(project, o)),
    session.call((o) => identity().getProject(project, o)),
  ]);
  for (const r of [log, chart, appList, viewList, envList, detail]) {
    if (r.status === "fulfilled") continue;
    if (isSessionExpired(r.reason)) redirectToRefresh(next);
    if (!isApiError(r.reason)) throw r.reason;
  }
  if (log.status === "fulfilled") {
    rows = log.value.requests ?? [];
    cursor = log.value.next_cursor ?? "";
  }
  if (chart.status === "fulfilled") timeline = chart.value;
  if (appList.status === "fulfilled") apps = appList.value.apps ?? [];
  if (viewList.status === "fulfilled") views = viewList.value.views ?? [];
  if (envList.status === "fulfilled") environments = envList.value.environments ?? [];
  const repositoryUrl = detail.status === "fulfilled" ? (detail.value.repository_url ?? null) : null;

  return (
    <AppShell context={context} project={project} view="explore" menu={<ExploreMenu />}>
      <ExploreView
        project={project}
        apps={apps}
        environments={environments}
        query={q}
        rows={rows}
        cursor={cursor}
        timeline={timeline}
        now={now}
        views={views}
        userId={context.user.id}
        admin={can(context.capabilities, project, "capture.manage")}
        view={viewParam(sp[VIEW_PARAM])}
        notice={later ? <SetupReminder project={project} /> : null}
        repositoryUrl={repositoryUrl}
      />
    </AppShell>
  );
}
