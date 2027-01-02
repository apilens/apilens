import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { RequestPage } from "@/components/explore/request-page";
import { getContext, getSession } from "@/lib/auth/server";
import { type NamedApp, identity, isApiError } from "@/lib/identity";
import { readDrawerTab, requestPageUrl } from "@/lib/request-detail";
import { findProject } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import "@/components/explore/explore.css";

export const metadata: Metadata = { title: "Request" };

type Params = { project: string; id: string };

// A request's own page (Figma 5.14): the link Copy link gives, where the drawer's Full page and a
// middle-click on a row go, and where other pages can link one request. It shows the drawer's
// panel, read in the browser from the same Route Handler (so loading, not found and could not load
// read as they do in the drawer). The project's apps are read here for their names.
export default async function RequestDetailPage({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { project, id: rawId } = await params;
  const id = decodeURIComponent(rawId);
  const tab = readDrawerTab((await searchParams).tab);
  const next = requestPageUrl(project, id, tab);
  const context = await getContext(next);
  if (!findProject(context, project)) notFound();

  let apps: NamedApp[] | null = null;
  try {
    const session = await getSession();
    apps = (await session.call((o) => identity().projectApps(project, o))).apps ?? [];
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (!isApiError(err)) throw err;
  }

  return (
    <AppShell context={context} project={project} view="explore">
      <RequestPage project={project} id={id} tab={tab} apps={apps} />
    </AppShell>
  );
}
