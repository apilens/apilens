"use server";

// Server Actions of the GitHub connection row in Project settings › Integrations (ADR 0026):
// start connecting (answers the App's install link, which the browser then opens) and disconnect.
// Re-checks input (a Server Action is a public POST endpoint); authorization is the API's
// (`project#manage_access`).
import { isProjectSlug } from "@/lib/api-keys";
import { connectionError, isInstallUrl } from "@/lib/github-connection";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type StartGitHubResult = { ok: true; url: string } | { ok: false; error: string };
export type DisconnectGitHubResult = { ok: true } | { ok: false; error: string };

/** The install link of the server's GitHub App for `project`. */
export async function startGitHubConnection(project: unknown): Promise<StartGitHubResult> {
  if (!isProjectSlug(project)) return { ok: false, error: connectionError("not_found") };
  return withActionSession(async (session) => {
    try {
      const { install_url } = await session.call((o) => identity().startRepositoryConnection(project, o));
      if (!isInstallUrl(install_url)) return { ok: false, error: connectionError(undefined) };
      return { ok: true, url: install_url };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: connectionError(err.code) };
    }
  });
}

/** Removes the project's GitHub connection. */
export async function disconnectGitHub(project: unknown): Promise<DisconnectGitHubResult> {
  if (!isProjectSlug(project)) return { ok: false, error: connectionError("not_found") };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().deleteRepositoryConnection(project, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: connectionError(err.code) };
    }
  });
}
