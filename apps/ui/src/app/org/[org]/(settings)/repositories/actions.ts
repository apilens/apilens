"use server";

// Server Actions of the organization Repositories page: starting the GitLab connection and removing
// the Repository connection. They
// re-checks its input (a Server Action is a public POST endpoint), calls the API as the signed-in
// user and answers a sentence to show. Authorization is the API's: organization owners and admins.
import { revalidatePath } from "next/cache";
import { identity, isApiError } from "@/lib/identity";
import { checkGitLabBaseUrl, repositoryError } from "@/lib/repository-connection";
import { orgHref } from "@/lib/routes";
import { withActionSession } from "@/lib/server-session";

export type RemoveConnectionResult = { ok: true } | { ok: false; error: string; code?: string };

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type AuthorizeGitLabResult = { ok: true; authorizeUrl: string } | { ok: false; error: string; field?: "base_url" | "application"; code?: string };

/**
 * GitLab's page where the admin authorizes the organization's OAuth application (`baseUrl`,
 * `applicationId`, `secret`). The browser goes there; GitLab sends it back to `/gitlab/authorized`.
 */
export async function authorizeGitLab(slug: string, baseUrl: string, applicationId: string, secret: string): Promise<AuthorizeGitLabResult> {
  if (typeof slug !== "string" || !SLUG.test(slug)) return { ok: false, error: repositoryError("not_found"), code: "not_found" };
  const checked = checkGitLabBaseUrl(typeof baseUrl === "string" ? baseUrl : "");
  if (!checked.ok) return { ok: false, error: checked.error, field: "base_url", code: "invalid_request" };
  const id = typeof applicationId === "string" ? applicationId.trim() : "";
  const key = typeof secret === "string" ? secret.trim() : "";
  if (!id || !key || id.length > 512 || key.length > 512) {
    return { ok: false, error: "Enter the application’s ID and secret, as GitLab shows them.", field: "application", code: "invalid_request" };
  }
  return withActionSession(async (session) => {
    try {
      const out = await session.call((o) => identity().authorizeGitLab(slug, { base_url: checked.url, application_id: id, secret: key }, o));
      return { ok: true as const, authorizeUrl: out.authorize_url };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false as const, error: repositoryError(err.code), code: err.code };
    }
  });
}

/** Removes the organization's Repository connection and the repositories its apps picked from it. */
export async function removeRepositoryConnection(slug: string): Promise<RemoveConnectionResult> {
  if (typeof slug !== "string" || !SLUG.test(slug)) return { ok: false, error: repositoryError("not_found"), code: "not_found" };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().deleteRepositoryConnection(slug, o));
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: repositoryError(err.code), code: err.code };
    }
    revalidatePath(orgHref(slug, "repositories"));
    return { ok: true };
  });
}
