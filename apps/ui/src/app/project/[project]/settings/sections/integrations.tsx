import { IntegrationsSettings } from "@/components/project-settings/integrations";
import { getSession } from "@/lib/auth/server";
import type { RepositoryConnectionState } from "@/lib/github-connection";
import { type Project, identity, isApiError } from "@/lib/identity";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

interface Loaded {
  project: Project | null;
  github: RepositoryConnectionState | null;
}

/**
 * `GET /projects/{slug}` for its repository link and `GET /projects/{slug}/repository-connection`
 * for the GitHub row; each null when the API could not answer.
 */
export async function load({ project, next }: SectionContext): Promise<Loaded> {
  const session = await getSession();
  const read = async <T,>(call: Parameters<typeof session.call<T>>[0]): Promise<T | null> => {
    try {
      return await session.call(call);
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(next);
      if (isApiError(err)) return null;
      throw err;
    }
  };
  const [p, github] = await Promise.all([
    read(() => session.call((o) => identity().getProject(project, o))),
    read(() => session.call((o) => identity().getRepositoryConnection(project, o))),
  ]);
  return { project: p, github };
}

export function render(loaded: Loaded, { project, projectName, search }: SectionContext) {
  return <IntegrationsSettings project={project} projectName={projectName} loaded={loaded.project} github={loaded.github} githubResult={search.github} />;
}
