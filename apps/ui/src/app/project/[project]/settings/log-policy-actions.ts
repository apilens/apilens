"use server";

// Server Action of project settings → Log policy: replaces an app's application log policy. It
// re-checks its input (a Server Action is a public POST endpoint), calls the API as the signed-in
// user and answers a sentence to show, never a raw error. Authorization is the API's:
// `project#manage_capture` (project admins, organization owners and admins).
import { isProjectSlug } from "@/lib/api-keys";
import { isAppId } from "@/lib/capture-policy";
import { type LogPolicy, identity, isApiError } from "@/lib/identity";
import { checkLogPolicy, logPolicyError } from "@/lib/log-policy";
import { withActionSession } from "@/lib/server-session";

export type SaveLogPolicyResult = { ok: true; policy: LogPolicy } | { ok: false; error: string; code?: string };

/** Saves `input` as the log policy of app `appId` in `project`. */
export async function saveLogPolicy(project: string, appId: string, input: unknown): Promise<SaveLogPolicyResult> {
  if (!isProjectSlug(project) || !isAppId(appId)) return { ok: false, error: logPolicyError("not_found"), code: "not_found" };
  const checked = checkLogPolicy(input);
  if (!checked.ok) return { ok: false, error: checked.error, code: "invalid_request" };
  return withActionSession(async (session) => {
    try {
      const policy = await session.call((o) => identity().putLogPolicy(appId, checked.policy, o));
      return { ok: true, policy };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: logPolicyError(err.code), code: err.code };
    }
  });
}
