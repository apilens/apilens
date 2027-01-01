"use server";

// Server Actions of the Apps list's row menu: keep a new app (acknowledge it), archive it, restore
// an archived or deleted one. They re-check their input (a Server Action is a public POST
// endpoint), call the API as the signed-in user and answer a sentence to show on failure.
// Authorization is the API's (`manage_capture` on the project). Removing an app is Project
// settings › Apps' removeApp.
import { isProjectSlug } from "@/lib/api-keys";
import { appActionError, isManagedAppId } from "@/lib/app-manage";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type AppsActionResult = { ok: true } | { ok: false; error: string };

type Call = "acknowledgeApp" | "archiveApp" | "restoreApp";

async function run(project: string, id: unknown, call: Call): Promise<AppsActionResult> {
  if (!isProjectSlug(project) || !isManagedAppId(id)) return { ok: false, error: appActionError("not_found") };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity()[call](project, id, o));
      return { ok: true as const };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false as const, error: appActionError(err.code, err.problem?.detail) };
    }
  });
}

/** Keeps a new app an SDK created: it stops being New. */
export async function keepApp(project: string, id: unknown) {
  return run(project, id, "acknowledgeApp");
}

/** Archives an app: it leaves the list, its data is kept, data sent with its name is rejected. */
export async function archiveApp(project: string, id: unknown) {
  return run(project, id, "archiveApp");
}

/** Restores an archived app, or a deleted one within its 30 days. */
export async function restoreApp(project: string, id: unknown) {
  return run(project, id, "restoreApp");
}
