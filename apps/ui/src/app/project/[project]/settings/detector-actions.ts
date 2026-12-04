"use server";

// Server Action of the Detectors (Project settings › Detectors): turn one on or off. It re-checks
// its input (a Server Action is a public POST endpoint), calls the API as the signed-in user and
// answers a sentence to show, never a raw error. Authorization is the API's
// (`project#manage_alerts`); the UI only hides what the user can't do.
import { alertError } from "@/lib/alerts";
import { isProjectSlug } from "@/lib/api-keys";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type DetectorActionResult = { ok: true } | { ok: false; error: string; code?: string };

const DETECTORS = ["error_burn", "client_error_burst", "latency_regression", "new_issue", "issue_escalation", "traffic_drop"];

export async function setDetectorEnabled(project: unknown, key: unknown, enabled: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || typeof key !== "string" || !DETECTORS.includes(key) || typeof enabled !== "boolean") {
    return { ok: false, error: alertError("not_found", "detector"), code: "not_found" };
  }
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().updateDetector(project, key, { enabled }, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: alertError(err.code, "detector"), code: err.code };
    }
  });
}
