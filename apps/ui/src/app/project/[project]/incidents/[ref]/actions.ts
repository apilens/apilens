"use server";

// Server Actions of an Incident's respond controls (ticket 09): acknowledge, resolve, reopen,
// assign, comment, edit the title and choose the Cause. Each re-checks its input (a Server Action is a public POST
// endpoint), calls the API as the signed-in user and answers a sentence to show, never a raw error.
// Authorization is the API's (`project#respond_incidents`); the UI only hides what the user can't do.
import { isProjectSlug } from "@/lib/api-keys";
import { type IncidentDetail, type IncidentSeverity, identity, isApiError } from "@/lib/identity";
import { type ServerSession, withActionSession } from "@/lib/server-session";

export type RespondResult = { ok: true } | { ok: false; error: string };

const FAILED: Record<string, string> = {
  conflict: "This incident changed since you opened it. Reload the page and try again.",
  forbidden: "Only people who can respond to incidents can do this.",
  not_found: "We couldn’t find this incident.",
  invalid_request: "That wasn’t accepted. Check the text and try again.",
};
const failure = (code: string) => FAILED[code] ?? "We couldn’t do that just now. Try again.";

const isRef = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isUserId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);

async function run(project: unknown, ref: unknown, fn: (s: ServerSession, project: string, ref: number) => Promise<IncidentDetail>): Promise<RespondResult> {
  if (!isProjectSlug(project) || !isRef(ref)) return { ok: false, error: failure("not_found") };
  return withActionSession(async (session) => {
    try {
      await fn(session, project, ref);
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: failure(err.code) };
    }
  });
}

export async function respondToIncident(project: unknown, ref: unknown, action: unknown): Promise<RespondResult> {
  if (action !== "acknowledge" && action !== "resolve" && action !== "reopen") return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => identity().respondToIncident(p, r, action, o)));
}

/** Asks the Incident to resolve itself when the next deploy of its apps lands, or withdraws the request. */
export async function resolveOnNextDeploy(project: unknown, ref: unknown, on: unknown): Promise<RespondResult> {
  if (typeof on !== "boolean") return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => (on ? identity().resolveIncidentOnDeploy(p, r, o) : identity().cancelIncidentResolveOnDeploy(p, r, o))));
}

/** Mutes the Incident's notifications until its Severity rises, or unmutes it. */
export async function muteUntilWorse(project: unknown, ref: unknown, on: unknown): Promise<RespondResult> {
  if (typeof on !== "boolean") return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => (on ? identity().quietIncident(p, r, o) : identity().unquietIncident(p, r, o))));
}

/** Assigns the Incident to a member, or to nobody when `userId` is null. */
export async function assignIncident(project: unknown, ref: unknown, userId: unknown): Promise<RespondResult> {
  if (userId !== null && !isUserId(userId)) return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => identity().assignIncident(p, r, userId, o)));
}

export async function commentOnIncident(project: unknown, ref: unknown, body: unknown): Promise<RespondResult> {
  const text = typeof body === "string" ? body.trim() : "";
  if (!text || text.length > 4000) return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => identity().commentOnIncident(p, r, text, o)));
}

/** Makes an Issue of the Incident's apps the Cause; no refresh replaces it afterwards. */
export async function setIncidentCause(project: unknown, ref: unknown, issueId: unknown): Promise<RespondResult> {
  if (!isUserId(issueId)) return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => identity().setIncidentCause(p, r, issueId, o)));
}

const SEVERITIES: readonly unknown[] = ["critical", "high", "medium", "low"];

/** Sets the Severity by hand; from then on it no longer changes on its own. */
export async function setIncidentSeverity(project: unknown, ref: unknown, severity: unknown): Promise<RespondResult> {
  if (!SEVERITIES.includes(severity)) return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => identity().setIncidentSeverity(p, r, severity as IncidentSeverity, o)));
}

export async function editIncidentTitle(project: unknown, ref: unknown, title: unknown): Promise<RespondResult> {
  const text = typeof title === "string" ? title.trim() : "";
  if (!text || text.length > 256) return { ok: false, error: failure("invalid_request") };
  return run(project, ref, (s, p, r) => s.call((o) => identity().editIncidentTitle(p, r, text, o)));
}
