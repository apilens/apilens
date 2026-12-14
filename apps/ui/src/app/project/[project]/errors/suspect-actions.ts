"use server";

// Server Action of "Not the cause" on an Issue's suspect commit (ADR 0026). Re-checks its input (a
// Server Action is a public POST endpoint) and answers a sentence to show, never a raw error.
// Authorization is the API's (`project#respond_incidents`).
import { isProjectSlug } from "@/lib/api-keys";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";
import { dismissError } from "@/lib/suspects";

export type DismissSuspectResult = { ok: true } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{4,64}$/i;

/** Dismisses `sha`, the suspect commit of `issue`: it is never the Issue's suspect again. */
export async function dismissSuspect(project: unknown, issue: unknown, sha: unknown): Promise<DismissSuspectResult> {
  if (!isProjectSlug(project) || typeof issue !== "string" || !UUID.test(issue) || typeof sha !== "string" || !SHA.test(sha)) {
    return { ok: false, error: dismissError("not_found") };
  }
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().dismissSuspect(project, issue, sha, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: dismissError(err.code) };
    }
  });
}
