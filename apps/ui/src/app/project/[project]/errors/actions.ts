"use server";

// Server Action of Issue triage (Incidents ticket 12): resolve, ignore or unresolve an Issue as the
// signed-in user. Re-checks its input (a Server Action is a public POST endpoint) and answers a
// sentence to show, never a raw error. Authorization is the API's (`project#respond_incidents`).
import { isProjectSlug } from "@/lib/api-keys";
import { identity, isApiError } from "@/lib/identity";
import { type ResolveChoice, resolveChoiceError } from "@/lib/issue-releases";
import { ISSUE_STATUSES, type IssueStatus, issueActionError } from "@/lib/issues";
import { withActionSession } from "@/lib/server-session";

export type IssueActionResult = { ok: true } | { ok: false; error: string };

const FINGERPRINT = /^[0-9a-f]{16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Confirms or rejects a 4xx response Fingerprint as server-caused; needs the respond permission. */
export async function setServerCaused(project: unknown, app: unknown, fingerprint: unknown, state: unknown): Promise<IssueActionResult> {
  if (!isProjectSlug(project) || typeof app !== "string" || !UUID.test(app) || typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint)) {
    return { ok: false, error: issueActionError("not_found") };
  }
  if (state !== "confirmed" && state !== "rejected") return { ok: false, error: issueActionError("invalid_request") };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().setServerCaused(project, { app_id: app, fingerprint, state }, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: issueActionError(err.code) };
    }
  });
}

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

/**
 * Resolves an Issue now, in the next release, in a release or in a commit. The API checks the
 * release and commit against the app's releases; its 422 sentence is shown as it is.
 */
export async function resolveIssue(project: unknown, issue: unknown, choice: unknown): Promise<IssueActionResult> {
  if (!isProjectSlug(project) || typeof issue !== "string" || issue.length === 0 || issue.length > 64) return { ok: false, error: issueActionError("not_found") };
  if (typeof choice !== "object" || choice === null) return { ok: false, error: issueActionError("invalid_request") };
  const raw = choice as Record<string, unknown>;
  const c: ResolveChoice = {
    resolution: raw.resolution as ResolveChoice["resolution"],
    ...(typeof raw.release === "string" ? { release: raw.release.trim() } : {}),
    ...(typeof raw.commit === "string" ? { commit: raw.commit.trim().toLowerCase() } : {}),
  };
  const invalid = resolveChoiceError(c);
  if (invalid) return { ok: false, error: invalid };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().setIssueStatus(project, issue, "resolved", o, c));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      if (err.status === 422 && err.problem?.detail) return { ok: false, error: sentence(err.problem.detail) };
      return { ok: false, error: issueActionError(err.code) };
    }
  });
}

/** The API's plain message as a sentence: capitalised, with a full stop. */
function sentence(s: string): string {
  const t = s.trim();
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
}
