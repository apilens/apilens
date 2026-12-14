"use server";

// Server Action of project settings → Releases (ADR 0026, Figma RL9): sets the project's release
// ordering (`PATCH /projects/{slug}` with `release_ordering`), which decides which release is
// "next" and when an issue counts as regressed. It re-checks its input (a Server Action is a public
// POST endpoint), calls the API as the signed-in user and answers a sentence to show.
import { isProjectSlug } from "@/lib/api-keys";
import { type ReleaseOrdering, identity, isApiError } from "@/lib/identity";
import { projectGeneralError } from "@/lib/project-general";
import { isReleaseOrdering } from "@/lib/releases";
import { withActionSession } from "@/lib/server-session";

export type SaveOrderingResult = { ok: true; ordering: ReleaseOrdering } | { ok: false; error: string; code?: string };

/** Saves `ordering` ("time" or "semver") as `project`'s release ordering. */
export async function saveReleaseOrdering(project: string, ordering: unknown): Promise<SaveOrderingResult> {
  if (!isProjectSlug(project)) return { ok: false, error: projectGeneralError("not_found"), code: "not_found" };
  if (!isReleaseOrdering(ordering)) return { ok: false, error: "Pick by time or by version.", code: "invalid_request" };
  return withActionSession(async (session) => {
    try {
      const saved = await session.call((o) => identity().updateProject(project, { release_ordering: ordering }, o));
      return { ok: true, ordering: saved.release_ordering ?? ordering };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: projectGeneralError(err.code), code: err.code };
    }
  });
}
