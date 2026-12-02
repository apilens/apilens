import { PrivacySettings } from "@/components/project-settings/privacy";
import { getSession } from "@/lib/auth/server";
import { type PrivacyPolicy, type ProjectAiContent, identity, isApiError } from "@/lib/identity";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

type Loaded = { policy: PrivacyPolicy | null; aiContent: ProjectAiContent | null };

/**
 * `GET /projects/{slug}/privacy-policy` (project-wide) and `GET /projects/{slug}/ai-content` (P8.3),
 * each null when the API could not answer.
 */
export async function load({ project, next }: SectionContext): Promise<Loaded> {
  const session = await getSession();
  const read = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(next);
      if (isApiError(err)) return null;
      throw err;
    }
  };
  const [policy, aiContent] = await Promise.all([
    read(() => session.call((o) => identity().getPrivacyPolicy(project, o))),
    read(() => session.call((o) => identity().getProjectAiContent(project, o))),
  ]);
  return { policy, aiContent };
}

export function render({ policy, aiContent }: Loaded, { project, projectName }: SectionContext) {
  return <PrivacySettings project={project} projectName={projectName} policy={policy} aiContent={aiContent} />;
}
