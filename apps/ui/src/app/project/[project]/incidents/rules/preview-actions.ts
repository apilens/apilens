"use server";

// The rule editor's preview (#982): the last 24 hours of the rule's metric for one app in one
// environment, as the signed-in user may read it: the traffic series, a resources series,
// instance events counted per hour, or one AI overview per hour. A Server Action is a public POST
// endpoint, so the input is re-checked; a failure answers a sentence, never a raw error.
import { METRICS } from "@/lib/alerts";
import { isProjectSlug } from "@/lib/api-keys";
import { type AlertMetric, identity, isApiError } from "@/lib/identity";
import { PREVIEW_RANGE, type PreviewData, aiValue, eventBuckets, previewSource, resourcePoints } from "@/lib/rule-preview";
import { withActionSession } from "@/lib/server-session";

export type PreviewResult = ({ ok: true } & PreviewData) | { ok: false; error: string };

const PREVIEW_FAILED = "We couldn’t load the last 24 hours for the preview just now.";
const HOUR_MS = 3_600_000;
const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
const KNOWN = new Set<string>(METRICS.map((m) => m.value));

export async function loadRulePreview(project: unknown, app: unknown, env: unknown, metric: unknown): Promise<PreviewResult> {
  const appId = str(app, 64);
  const alertMetric = typeof metric === "string" && KNOWN.has(metric) ? (metric as AlertMetric) : null;
  const source = alertMetric ? previewSource(alertMetric) : null;
  if (!isProjectSlug(project) || appId === null || alertMetric === null || source === null) return { ok: false, error: PREVIEW_FAILED };
  const environment = str(typeof env === "string" ? env.trim() : env, 64) ?? "";
  return withActionSession(async (s): Promise<PreviewResult> => {
    try {
      switch (source.kind) {
        case "traffic": {
          const ts = await s.call((o) => identity().trafficTimeseries(project, { range: PREVIEW_RANGE, app: appId, env: environment }, o));
          return { ok: true, kind: "traffic", bucket_seconds: ts.bucket_seconds, points: ts.points ?? [] };
        }
        case "resource": {
          const series = await s.call((o) => identity().appResources(project, appId, { metric: source.metric, range: PREVIEW_RANGE, environment }, o));
          return { ok: true, kind: "values", bucket_seconds: series.bucket_seconds, points: resourcePoints(series.points ?? []) };
        }
        case "events": {
          const found = await s.call((o) => identity().instanceEvents(project, appId, { range: PREVIEW_RANGE, environment }, o));
          return { ok: true, kind: "values", bucket_seconds: 3600, points: eventBuckets(found.events ?? [], source.events, found.from, found.to, 3600) };
        }
        case "logs": {
          const t = await s.call((o) => identity().logTimeline(project, { range: PREVIEW_RANGE, app: appId, env: environment, filter: [`level:gte:${source.level}`] }, o));
          return { ok: true, kind: "values", bucket_seconds: t.bucket_seconds, points: (t.buckets ?? []).map((b) => ({ ts: b.ts, value: b.total })) };
        }
        case "ai": {
          const end = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
          const hours = Array.from({ length: 24 }, (_, k) => end - (24 - k) * HOUR_MS);
          const points = await Promise.all(
            hours.map(async (from) => {
              const o = await s.call((c) => identity().aiOverview(project, { app: appId, env: environment, from: new Date(from).toISOString(), to: new Date(from + HOUR_MS).toISOString() }, c));
              return { ts: new Date(from).toISOString(), value: aiValue(alertMetric, o) };
            }),
          );
          return { ok: true, kind: "values", bucket_seconds: 3600, points };
        }
      }
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: PREVIEW_FAILED };
    }
  });
}
