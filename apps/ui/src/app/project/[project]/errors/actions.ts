"use server";

// Server Action of Issue triage (Incidents ticket 12): resolve, ignore or unresolve an Issue as the
// signed-in user. Re-checks its input (a Server Action is a public POST endpoint) and answers a
// sentence to show, never a raw error. Authorization is the API's (`project#respond_incidents`).
import { isProjectSlug } from "@/lib/api-keys";
import { identity, isApiError } from "@/lib/identity";
import { ISSUE_STATUSES, type IssueStatus, issueActionError } from "@/lib/issues";
import { withActionSession } from "@/lib/server-session";

export type IssueActionResult = { ok: true } | { ok: false; error: string };

export async function setIssueStatus(project: unknown, issue: unknown, status: unknown): Promise<IssueActionResult> {
  if (!isProjectSlug(project) || typeof issue !== "string" || issue.length === 0 || issue.length > 64) return { ok: false, error: issueActionError("not_found") };
  if (!(ISSUE_STATUSES as readonly unknown[]).includes(status)) return { ok: false, error: issueActionError("invalid_request") };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().setIssueStatus(project, issue, status as IssueStatus, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: issueActionError(err.code) };
    }
  });
}
