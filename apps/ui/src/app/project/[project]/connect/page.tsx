import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AppShell } from "@/components/app-shell";
import { ConnectWizard } from "@/components/connect/connect-wizard";
import { getContext, getSession } from "@/lib/auth/server";
import { env } from "@/lib/env";
import { identity } from "@/lib/identity";
import { withSetupReminder } from "@/lib/install";
import { connectPath } from "@/lib/landing";
import { projectHref } from "@/lib/routes";
import { findProject } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: "Connect an app" };

// Connect an app: the three-step setup a project opens with until its first request.
export default async function ConnectPage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const context = await getContext(connectPath(project));
  const found = findProject(context, project);
  if (!found) notFound();
  // The app list only words "already exists" in step 1; without it the wizard still works.
  const session = await getSession();
  const apps = await session.call((o) => identity().listManagedApps(project, o)).catch((err) => {
    if (isSessionExpired(err)) redirectToRefresh(connectPath(project));
    return null;
  });
  const appSlugs = (apps?.apps ?? []).filter((a) => !a.is_default && !a.deleted_at).map((a) => a.slug);
  return (
    // Explore is the active sidebar item: this is what a project shows until its first request. The
    // sidebar opens expanded (until the user picks a mode) so Project settings is in sight.
    <AppShell context={context} project={project} view="explore" rail="expanded">
      <Suspense fallback={null}>
        <ConnectWizard
          project={project}
          projectName={found.project.name}
          org={found.org.slug}
          orgName={found.org.name}
          ingestUrl={env().publicIngestUrl}
          appSlugs={appSlugs}
          laterHref={withSetupReminder(projectHref(project, "explore"))}
        />
      </Suspense>
    </AppShell>
  );
}
