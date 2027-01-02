"use server";

// Server Actions of an app's ⋯ menu: keep a new app (acknowledge it), archive it, merge it into
// another app, restore an archived, merged or deleted one. They re-check their input (a Server Action is a public POST
// endpoint), call the API as the signed-in user and answer a sentence to show on failure.
// Authorization is the API's (`manage_capture` on the project). Removing an app is Project
// settings › Apps' removeApp.
import { isProjectSlug } from "@/lib/api-keys";
import { appActionError, isManagedAppId } from "@/lib/app-manage";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type AppsActionResult = { ok: true } | { ok: false; error: string };

type Call = "acknowledgeApp" | "archiveApp" | "restoreApp";

async function run(project: string, id: unknown, call: Call | { into: string }): Promise<AppsActionResult> {
  if (!isProjectSlug(project) || !isManagedAppId(id)) return { ok: false, error: appActionError("not_found") };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => (typeof call === "string" ? identity()[call](project, id, o) : identity().mergeApp(project, id, call.into, o)));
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

/** Archives an app: it leaves the list and its data is kept; data sent with its name brings it back. */
export async function archiveApp(project: string, id: unknown) {
  return run(project, id, "archiveApp");
}

/** Merges an app into another active app (a typo or a fork): its name becomes an alias of `into`. */
export async function mergeApp(project: string, id: unknown, into: unknown) {
  if (!isManagedAppId(into) || into === id) return { ok: false as const, error: appActionError("not_found") };
  return run(project, id, { into });
}

/** Restores an archived or merged app, or a deleted one within its 30 days. */
export async function restoreApp(project: string, id: unknown) {
  return run(project, id, "restoreApp");
}
