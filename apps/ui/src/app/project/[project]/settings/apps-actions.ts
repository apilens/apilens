"use server";

// Server Actions of project settings → Apps: rename an app or remove it. They re-check their input
// (a Server Action is a public POST endpoint), call the API as the signed-in user and answer a
// sentence to show on failure, never a raw error. Authorization is the API's (`manage_capture` on
// the project: project admins, organization owners and admins). Neither needs a recent sign-in.
import { isProjectSlug } from "@/lib/api-keys";
import { appActionError, checkAppName, isManagedAppId } from "@/lib/app-manage";
import { identity, isApiError } from "@/lib/identity";
import { type ServerSession, withActionSession } from "@/lib/server-session";

export type AppActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string; code?: string };

const refused = (code: string, detail?: string | null) => ({ ok: false as const, error: appActionError(code, detail), code });

async function run<T extends object>(call: (session: ServerSession) => Promise<T>): Promise<AppActionResult<T>> {
  return withActionSession(async (session) => {
    try {
      return { ok: true as const, ...(await call(session)) };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return refused(err.code, err.problem?.detail);
    }
  });
}

/** Renames app `id` of `project` to `name` (trimmed); the slug SDKs send never changes. */
export async function renameApp(project: string, id: unknown, name: unknown): Promise<AppActionResult<{ name: string }>> {
  if (!isProjectSlug(project) || !isManagedAppId(id)) return refused("not_found");
  const checked = typeof name === "string" ? checkAppName(name) : null;
  if (!checked?.ok) return { ok: false, error: checked?.error ?? "Enter a name.", code: "invalid_request" };
  return run(async (session) => {
    await session.call((o) => identity().renameApp(project, id, checked.name, o));
    return { name: checked.name };
  });
}

/** Removes (deletes) app `id` of `project`: its name is held for 30 days, then freed. */
export async function removeApp(project: string, id: unknown): Promise<AppActionResult> {
  if (!isProjectSlug(project) || !isManagedAppId(id)) return refused("not_found");
  return run(async (session) => {
    await session.call((o) => identity().deleteApp(project, id, o));
    return {};
  });
}
