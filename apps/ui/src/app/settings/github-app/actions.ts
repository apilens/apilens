"use server";

// Server Action of the instance GitHub App page: starting GitHub's manifest flow. Authorization is
// the API's: an instance admin (`identity.instance_admins`).
import { type GitHubManifestStart, identity, isApiError } from "@/lib/identity";
import { checkGitHubBaseUrl, repositoryError } from "@/lib/repository-connection";
import { withActionSession } from "@/lib/server-session";

export type StartManifestResult = { ok: true; start: GitHubManifestStart } | { ok: false; error: string; code?: string };

/** The manifest and the GitHub URL to POST it to, for the GitHub at `baseUrl`. */
export async function startGitHubManifest(baseUrl: string): Promise<StartManifestResult> {
  const checked = checkGitHubBaseUrl(typeof baseUrl === "string" ? baseUrl : "");
  if (!checked.ok) return { ok: false, error: checked.error, code: "invalid_request" };
  return withActionSession(async (session) => {
    try {
      return { ok: true as const, start: await session.call((o) => identity().startGitHubManifest(checked.url, o)) };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false as const, error: repositoryError(err.code), code: err.code };
    }
  });
}
