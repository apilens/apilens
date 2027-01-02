import { notFound, redirect } from "next/navigation";
import { getProjectContext, getSession } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { connectPath, homeView } from "@/lib/landing";
import { projectHref } from "@/lib/routes";
import { findProject } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

// `/project/<project>` alone opens the project on the user's home view, or on Connect an app while
// the project has never received data. When the status can't be read, the home view opens.
export default async function ProjectIndex({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const context = await getProjectContext(project);
  if (!findProject(context, project)) notFound();
  const session = await getSession();
  const status = await session.call((o) => identity().ingestStatus(project, o)).catch((err) => {
    if (isSessionExpired(err)) redirectToRefresh(projectHref(project));
    return null;
  });
  if (status && !status.received) redirect(connectPath(project));
  redirect(projectHref(project, homeView(context)));
}
