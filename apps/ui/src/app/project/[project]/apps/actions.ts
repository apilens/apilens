"use server";

// Server Actions of the Apps page: rename, archive, restore, keep (acknowledge), merge and delete an
// app of a project (`/projects/{slug}/apps/{id}`). Each one re-checks its input (a Server Action is
// a public POST endpoint), calls the API as the signed-in user, revalidates the page and answers a
// sentence to show, never a raw error. Authorization is the API's: `capture.manage`.
import { revalidatePath } from "next/cache";
import { isProjectSlug } from "@/lib/api-keys";
import { appActionError, checkAppName, isManagedAppId } from "@/lib/app-manage";
import { appsHref } from "@/lib/apps";
import { type AppConnectedRepositories, type CallOptions, identity, isApiError, type PathCheck } from "@/lib/identity";
import { repositoryError } from "@/lib/repository-connection";
import { checkRepositoryUrl } from "@/lib/repository";
import { withActionSession } from "@/lib/server-session";

export type AppActionResult = { ok: true } | { ok: false; error: string; code?: string };

type Call = (o: CallOptions & { accessToken: string }) => Promise<void>;

async function run(project: string, call: Call): Promise<AppActionResult> {
  return withActionSession(async (session) => {
    try {
      await session.call(call);
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: appActionError(err.code, err.problem?.detail), code: err.code };
    }
    revalidatePath(appsHref(project));
    return { ok: true };
  });
}

function checked(project: string, id: string): AppActionResult | null {
  if (!isProjectSlug(project)) return { ok: false, error: appActionError("not_found"), code: "not_found" };
  if (!isManagedAppId(id)) return { ok: false, error: appActionError("not_found"), code: "not_found" };
  return null;
}

/** Renames app `id`; the slug SDKs send does not change. */
export async function renameApp(project: string, id: string, name: string): Promise<AppActionResult> {
  const bad = checked(project, id);
  if (bad) return bad;
  const n = checkAppName(typeof name === "string" ? name : "");
  if (!n.ok) return { ok: false, error: n.error };
  return run(project, (o) => identity().renameApp(project, id, n.name, o));
}

export async function archiveApp(project: string, id: string): Promise<AppActionResult> {
  return checked(project, id) ?? run(project, (o) => identity().archiveApp(project, id, o));
}

export async function restoreApp(project: string, id: string): Promise<AppActionResult> {
  return checked(project, id) ?? run(project, (o) => identity().restoreApp(project, id, o));
}

/** Keeps a new app the SDK created: it is no longer flagged as new. */
export async function acknowledgeApp(project: string, id: string): Promise<AppActionResult> {
  return checked(project, id) ?? run(project, (o) => identity().acknowledgeApp(project, id, o));
}

/** Sends app `id`'s future data to `into`; its past data stays where it is. */
export async function mergeApp(project: string, id: string, into: string): Promise<AppActionResult> {
  const bad = checked(project, id);
  if (bad) return bad;
  if (!isManagedAppId(into) || into === id) return { ok: false, error: "Pick an active app other than this one." };
  return run(project, (o) => identity().mergeApp(project, id, into, o));
}

/** Deletes app `id`: its name is reserved (data rejected) for 30 days, restorable until then. */
export async function deleteApp(project: string, id: string): Promise<AppActionResult> {
  return checked(project, id) ?? run(project, (o) => identity().deleteApp(project, id, o));
}

/** What saving an app's repository answers: `mismatch` says why frames don't match the saved mapping in the connected repository. */
export type AppRepositoryResult = { ok: true; mismatch?: string } | { ok: false; error: string; code?: string };

/**
 * Sets app `id`'s own repository ("" uses the project's) and the path mapping from stack paths to repository paths. With a
 * repository picked from the organization's connection, the API checks the mapping against it.
 */
export async function saveAppRepository(project: string, id: string, form: { repository_url: string; path_from: string; path_to: string }): Promise<AppRepositoryResult> {
  const bad = checked(project, id);
  if (bad) return bad;
  const { repository_url, path_from, path_to } = form ?? {};
  if (typeof repository_url !== "string" || typeof path_from !== "string" || typeof path_to !== "string") return { ok: false, error: appActionError("invalid_request"), code: "invalid_request" };
  const repo = checkRepositoryUrl(repository_url);
  if (!repo.ok) return { ok: false, error: repo.error, code: "invalid_request" };
  let check: PathCheck | undefined;
  const result = await run(project, (o) =>
    identity()
      .putAppRepository(id, { repository_url: repo.url, path_from, path_to }, o)
      .then((saved) => {
        check = saved?.path_check;
      }),
  );
  if (result.ok && check?.state === "mismatch") return { ok: true, mismatch: check.reason || "Frames don’t match this mapping." };
  return result;
}

export type ConnectedRepositoriesResult = { ok: true; data: AppConnectedRepositories } | { ok: false; error: string; code?: string };

/** The repositories app `id`'s organization connection grants, and the one the app picked. */
export async function loadConnectedRepositories(project: string, id: string): Promise<ConnectedRepositoriesResult> {
  const bad = checked(project, id);
  if (bad && !bad.ok) return bad;
  return withActionSession(async (session) => {
    try {
      return { ok: true as const, data: await session.call((o) => identity().getAppConnectedRepositories(id, o)) };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false as const, error: repositoryError(err.code), code: err.code };
    }
  });
}

/** Picks app `id`'s repository from its organization's connection; "" clears the pick. */
export async function saveConnectedRepository(project: string, id: string, repository: string): Promise<AppActionResult> {
  const bad = checked(project, id);
  if (bad) return bad;
  if (typeof repository !== "string" || repository.length > 512) return { ok: false, error: repositoryError("invalid_request"), code: "invalid_request" };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().putAppConnectedRepository(id, repository, o));
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false as const, error: repositoryError(err.code), code: err.code };
    }
    revalidatePath(appsHref(project));
    return { ok: true as const };
  });
}
