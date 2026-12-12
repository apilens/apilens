"use server";

// Server Action of the organization Repositories page: removing the Repository connection. It
// re-checks its input (a Server Action is a public POST endpoint), calls the API as the signed-in
// user and answers a sentence to show. Authorization is the API's: organization owners and admins.
import { revalidatePath } from "next/cache";
import { identity, isApiError } from "@/lib/identity";
import { repositoryError } from "@/lib/repository-connection";
import { orgHref } from "@/lib/routes";
import { withActionSession } from "@/lib/server-session";

export type RemoveConnectionResult = { ok: true } | { ok: false; error: string; code?: string };

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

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
