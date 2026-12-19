"use server";

// The Incidents list's preview: what the side pane shows of the selected Incident, read as the
// signed-in user. Only the few fields the pane needs leave the server, never the Evidence's payloads.
import { isProjectSlug } from "@/lib/api-keys";
import { type CurvePoint, type DiagnosisAnswer, identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export interface IncidentPreview {
  cause: string | null;
  diagnosis: { label: string; state: DiagnosisAnswer["state"]; reason: string }[];
  points: CurvePoint[];
  alerts: { firing: number; total: number };
}

export type PreviewResult = { ok: true; preview: IncidentPreview } | { ok: false };

const DIAGNOSIS = [
  ["origin", "Origin"],
  ["suspect_deploy", "Suspect deploy"],
  ["code", "Code"],
] as const;

export async function loadIncidentPreview(project: unknown, ref: unknown): Promise<PreviewResult> {
  if (!isProjectSlug(project) || typeof ref !== "number" || !Number.isInteger(ref) || ref <= 0) return { ok: false };
  return withActionSession(async (s) => {
    try {
      const [incident, evidence] = await Promise.all([s.call((o) => identity().getIncident(project, ref, o)), s.call((o) => identity().getIncidentEvidence(project, ref, o)).catch(() => null)]);
      const curve = evidence?.captured ? (evidence.curve.windows ?? []).find((w) => w.around === "incident") : undefined;
      const diagnosis = evidence?.diagnosis;
      const alerts = incident.alerts ?? [];
      return {
        ok: true,
        preview: {
          cause: incident.cause?.title ?? null,
          diagnosis: diagnosis ? DIAGNOSIS.map(([key, label]) => ({ label, state: diagnosis[key].state, reason: diagnosis[key].reason })) : [],
          points: (curve?.points ?? []).map(({ t, requests, failures, p95_ms }) => ({ t, requests, failures, p95_ms })),
          alerts: { firing: alerts.filter((a) => a.state === "triggered").length, total: alerts.length },
        },
      };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false };
    }
  });
}
