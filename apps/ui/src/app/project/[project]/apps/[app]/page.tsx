import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { AppHeader } from "@/components/apps/app-header";
import { appHeader, appHref } from "@/lib/app-page";
import { appsHref } from "@/lib/apps-list";
import { getContext, getSession } from "@/lib/auth/server";
import { type AppReports, type AppsTraffic, type CallOptions, type ManagedApp, identity, isApiError } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import { resolveTimeZone } from "@/lib/time-zone";
import "@/components/traffic/traffic.css";
import "@/components/apps/apps.css";

type Params = { project: string; app: string };

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { app } = await params;
  return { title: decodeURIComponent(app) };
}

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

// An app's page (Figma 5.15 "App page"): for now its header, from the app's lifecycle
// (`GET /projects/{slug}/apps`), its last hour (`GET /traffic/apps`) and what its SDKs reported at
// startup (`GET /apps/{id}/metadata`). A merged app's link goes to the app it was merged into; an
// app the project doesn't have (or no longer lists) says so, with a way back to Apps.
export default async function AppPage({ params }: { params: Promise<Params> }) {
  const { project, app: raw } = await params;
  const slug = decodeURIComponent(raw);
  const next = appHref(project, slug);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();

  const managed = await read<{ apps: ManagedApp[] | null }>(next, (o) => identity().listManagedApps(project, o));
  if (managed === null) throw new Error("The app could not be loaded.");
  const app = (managed.apps ?? []).find((a) => a.slug === slug);
  if (app?.state === "merged" && app.merged_into_slug) redirect(appHref(project, app.merged_into_slug));

  if (!app || app.state !== "active") {
    return (
      <AppShell context={context} project={project} view="apps">
        <div className="page tr ap">
          <div className="ap-notfound">
            <h1 className="ap-empty__title">This app isn’t in the project</h1>
            <p className="ap-empty__body">It may have been deleted or merged into another app, or the link is wrong.</p>
            <p className="ap-empty__actions">
              <Link className="cp-link" href={appsHref(project)}>
                Back to Apps
              </Link>
            </p>
          </div>
        </div>
      </AppShell>
    );
  }

  const [traffic, reports] = await Promise.all([
    read<AppsTraffic>(next, (o) => identity().appsTraffic(project, { range: "1h" }, o)),
    read<AppReports>(next, (o) => identity().appReports(app.id, o)),
  ]);
  const header = appHeader(
    app,
    (traffic?.apps ?? []).find((a) => a.app_id === app.id),
    reports ? (reports.environments ?? []) : null,
    Date.now(),
    resolveTimeZone(context.user.preferences),
  );

  return (
    <AppShell context={context} project={project} view="apps">
      <div className="page tr ap">
        <AppHeader project={project} app={header} />
      </div>
    </AppShell>
  );
}
