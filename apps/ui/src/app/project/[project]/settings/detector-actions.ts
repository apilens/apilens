"use server";

// Server Actions of the Detectors (Project settings › Detectors): turn one on or off, set its
// Sensitivity, override it for an app, exclude an app, endpoint or status code, and mute it or an
// Alert rule. Each re-checks its input (a Server Action is a public POST endpoint), calls the API
// as the signed-in user and answers a sentence to show, never a raw error. Authorization is the
// API's (`project#manage_alerts`); the UI only hides what the user can't do.
import { alertError } from "@/lib/alerts";
import { isProjectSlug } from "@/lib/api-keys";
import { type CreateMuteBody, type DetectorExclusion, identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type DetectorActionResult = { ok: true } | { ok: false; error: string; code?: string };

const DETECTORS = ["error_burn", "client_error_burst", "latency_regression", "new_issue", "issue_escalation", "traffic_drop", "release"] as const;
const SENSITIVITIES = ["low", "medium", "high"] as const;
// The types are derived from the lists the actions check input against, so the two cannot drift.
export type DetectorKey = (typeof DETECTORS)[number];
export type Sensitivity = (typeof SENSITIVITIES)[number];
const KINDS: string[] = ["app", "endpoint", "status_code"];
const bad: DetectorActionResult = { ok: false, error: alertError("not_found", "detector"), code: "not_found" };

const isDetector = (v: unknown): v is DetectorKey => typeof v === "string" && (DETECTORS as readonly string[]).includes(v);
const isSensitivity = (v: unknown): v is Sensitivity => typeof v === "string" && (SENSITIVITIES as readonly string[]).includes(v);
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);

type Session = Parameters<Parameters<typeof withActionSession>[0]>[0];
type Call = Parameters<Session["call"]>[0];

async function write(call: Call): Promise<DetectorActionResult> {
  return withActionSession(async (session) => {
    try {
      await session.call(call);
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: alertError(err.code, "detector"), code: err.code };
    }
  });
}

export async function setDetectorEnabled(project: unknown, key: unknown, enabled: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || !isDetector(key) || typeof enabled !== "boolean") return bad;
  return write((o) => identity().updateDetector(project, key, { enabled }, o));
}

export async function setDetectorSensitivity(project: unknown, key: unknown, sensitivity: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || !isDetector(key) || !isSensitivity(sensitivity)) return bad;
  return write((o) => identity().updateDetector(project, key, { sensitivity }, o));
}

/** An app's own setting; "follow" for either field defers to the project's, both removes the override. */
export async function setDetectorAppOverride(project: unknown, key: unknown, app: unknown, enabled: unknown, sensitivity: unknown): Promise<DetectorActionResult> {
  const on = enabled === "on" ? true : enabled === "off" ? false : enabled === "follow" ? null : undefined;
  const level = sensitivity === "follow" ? null : isSensitivity(sensitivity) ? sensitivity : undefined;
  if (!isProjectSlug(project) || !isDetector(key) || !isId(app) || on === undefined || level === undefined) return bad;
  return write((o) => identity().updateDetectorApp(project, key, app, { enabled: on, sensitivity: level }, o));
}

export async function addDetectorExclusion(project: unknown, key: unknown, kind: unknown, app: unknown, value: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || !isDetector(key) || typeof kind !== "string" || !KINDS.includes(kind) || typeof value !== "string") return bad;
  const appId = typeof app === "string" && app !== "" ? app : undefined;
  if (appId !== undefined && !isId(appId)) return bad;
  return write((o) =>
    identity().createDetectorExclusion(project, key, { kind: kind as DetectorExclusion["kind"], ...(appId ? { app_id: appId } : {}), ...(kind === "app" ? {} : { value: value.trim() }) }, o),
  );
}

export async function removeDetectorExclusion(project: unknown, id: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || !isId(id)) return bad;
  return write((o) => identity().deleteDetectorExclusion(project, id, o));
}

export async function addMute(project: unknown, target: unknown, app: unknown, endpoint: unknown, minutes: unknown, from: unknown, until: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || typeof target !== "string") return bad;
  const [kind, id] = target.split(":");
  const body: CreateMuteBody = {};
  if (kind === "detector" && isDetector(id)) {
    body.detector = id;
    if (typeof app === "string" && isId(app)) body.app_id = app;
    if (typeof endpoint === "string" && endpoint.trim()) body.endpoint = endpoint.trim();
  } else if (kind === "rule" && isId(id)) body.rule_id = id;
  else return bad;
  const start = typeof from === "string" && from ? new Date(from) : null;
  const end = typeof until === "string" && until ? new Date(until) : null;
  if (start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
    body.starts_at = start.toISOString();
    body.ends_at = end.toISOString();
  } else if (typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0) body.duration_minutes = minutes;
  else return bad;
  return write((o) => identity().createMute(project, body, o));
}

export async function liftMute(project: unknown, id: unknown): Promise<DetectorActionResult> {
  if (!isProjectSlug(project) || !isId(id)) return bad;
  return write((o) => identity().deleteMute(project, id, o));
}
