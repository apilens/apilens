import { ReleasesSettings } from "@/components/project-settings/releases";
import { getSession } from "@/lib/auth/server";
import { type ProjectApps, type ProjectDetail, identity, isApiError } from "@/lib/identity";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

export interface Loaded {
  project: ProjectDetail | null;
  /** The first app's name, for the snippet; empty when unknown. */
  appName: string;
}

/** `GET /projects/{slug}` for its release ordering, and its apps for the snippet's app name. */
export async function load({ project, next }: SectionContext): Promise<Loaded> {
  const session = await getSession();
  const get = async <T,>(fn: Parameters<typeof session.call<T>>[0]): Promise<T | null> => {
    try {
      return await session.call(fn);
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(next);
      if (isApiError(err)) return null;
      throw err;
    }
  };
  const [p, apps] = await Promise.all([get<ProjectDetail>((o) => identity().getProject(project, o)), get<ProjectApps>((o) => identity().projectApps(project, o))]);
  return { project: p, appName: apps?.apps?.[0]?.slug ?? "" };
}

export function render(loaded: Loaded, { project, projectName }: SectionContext) {
  return <ReleasesSettings project={project} projectName={projectName} loaded={loaded.project} appName={loaded.appName} />;
}
