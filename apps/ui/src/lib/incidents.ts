// Incidents (ADR 0012): the pure helpers of the Incidents list and detail pages.
import { ruleHref } from "./alerts";
import { appHref } from "./apps";
import { rangeCovering } from "./changes";
import { errorsHref } from "./errors";
import { exploreHref } from "./explore";
import { NO_FILTERS } from "./explore-filters";
import { isoSecond } from "./explore-timeline";
import { formatPercent } from "./format";
import { healthChecksPath } from "./health-checks";
import type { AnonymousTraffic, BreakdownDimensionKey, BreakdownValue, CurvePoint, CurveWindow, EvidenceLog, EvidenceRole, IncidentAlert, IncidentBreakdowns, IncidentEvidence, IncidentImpact, IncidentState, IncidentSummary, NamedApp, SuspectCommit, TimelineEntry, TraceLog } from "./identity";
import { serverCausedActions } from "./issues";
import { projectHref } from "./routes";
import { endpointHref } from "./traffic";

export const STATE_LABEL: Record<IncidentState, string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };

/** The Incidents list's views, Unresolved (open and acknowledged) first as the default. */
export const INCIDENT_VIEWS = ["unresolved", "acknowledged", "resolved", "all"] as const;
export type IncidentView = (typeof INCIDENT_VIEWS)[number];
export const INCIDENT_VIEW_LABEL: Record<IncidentView, string> = { unresolved: "Unresolved", acknowledged: "Acknowledged", resolved: "Resolved", all: "All" };
export const INCIDENT_VIEW_STATES: Record<IncidentView, readonly IncidentState[]> = { unresolved: ["open", "acknowledged"], acknowledged: ["acknowledged"], resolved: ["resolved"], all: ["open", "acknowledged", "resolved"] };

/** The view in a `?view=` value; anything else is the default. */
export const incidentView = (v: unknown): IncidentView => (INCIDENT_VIEWS.includes(v as IncidentView) ? (v as IncidentView) : "unresolved");

/** The Incident number in a `/incidents/<ref>` segment, or null when it is not a positive whole number. */
export function incidentRef(segment: string | undefined): number | null {
  return segment && /^[1-9]\d{0,9}$/.test(segment) ? Number(segment) : null;
}

const channelName = (e: TimelineEntry) => (typeof e.payload.channel_name === "string" && e.payload.channel_name ? e.payload.channel_name : "a channel");

const capitalised = (v: unknown) => {
  const s = String(v ?? "");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

const linkLabel = (e: TimelineEntry) => String(e.payload.title || e.payload.url || "");
const SEVERITY_ORDER = ["low", "medium", "high", "critical"];
const severityVerb = (e: TimelineEntry) => {
  if (e.payload.by === "user") return "set";
  return SEVERITY_ORDER.indexOf(String(e.payload.to)) < SEVERITY_ORDER.indexOf(String(e.payload.from)) ? "lowered" : "raised";
};

/** What a Timeline entry says happened. */
export function timelineText(e: TimelineEntry): string {
  const source = (e.payload.source as { name?: unknown } | undefined)?.name;
  const named = typeof source === "string" && source ? `: ${source}` : "";
  switch (e.kind) {
    case "opened":
      return "Incident opened";
    case "alert_joined":
      return `Alert joined${named}`;
    case "alert_resolved":
      return `Alert resolved${named}`;
    case "resolved": {
      const firing = Array.isArray(e.payload.firing_alerts) ? e.payload.firing_alerts.length : 0;
      const still = firing > 0 ? ` with ${firing} ${firing === 1 ? "alert" : "alerts"} still firing` : "";
      const release = e.payload.release;
      if (typeof release !== "string") return `Incident resolved${still}`;
      return `Resolved: ${release ? `${release} deployed` : "a deploy landed"}${still}`;
    }
    case "acknowledged":
      return "Incident acknowledged";
    case "reopened":
      return "Incident reopened";
    case "resolve_on_deploy":
      return "Set to resolve when the next deploy lands";
    case "resolve_on_deploy_cancelled":
      return "No longer set to resolve on the next deploy";
    case "quieted":
      return "Muted until it gets worse";
    case "quiet_ended":
      return typeof e.payload.severity === "string" ? `Unmuted: severity rose to ${capitalised(e.payload.severity)}` : "Unmuted";
    case "assigned": {
      const to = (e.payload.assignee as { label?: unknown } | null | undefined)?.label;
      return typeof to === "string" && to ? `Assigned to ${to}` : "Unassigned";
    }
    case "commented":
      return String(e.payload.body ?? "");
    case "title_edited":
      return `Title changed to ${String(e.payload.title ?? "")}`;
    case "cause_changed":
      return `Cause changed to ${String(e.payload.title ?? "")}`;
    case "severity_changed":
      return `Severity ${severityVerb(e)} from ${capitalised(e.payload.from)} to ${capitalised(e.payload.to)}`;
    case "link_added":
      return `Linked ${linkLabel(e)}`;
    case "link_removed":
      return `Removed link ${linkLabel(e)}`;
    case "origin_linked":
      return e.payload.direction === "affects"
        ? `${linkedName(e)} is affected by this Incident`
        : `Linked to ${linkedName(e)} as its likely origin`;
    case "origin_unlinked":
      return e.payload.direction === "affects" ? `${linkedName(e)} is no longer affected by this Incident` : `No longer linked to ${linkedName(e)} as its likely origin`;
    case "notification_sent":
      return `Notified ${channelName(e)}`;
    case "notification_failed":
      return `Notification to ${channelName(e)} failed`;
    case "not_notified":
      return e.payload.reason === "quiet" ? "Not notified: muted until it gets worse" : "Not notified: non-production";
    case "mute_active":
      return "Mute active: not notified";
  }
}

function linkedName(e: TimelineEntry): string {
  const app = typeof e.payload.app === "string" && e.payload.app ? ` (${e.payload.app})` : "";
  return `${String(e.payload.reference ?? "An Incident")}${app}`;
}

const SOURCE_LABEL: Record<IncidentAlert["source"]["kind"], string> = {
  rule: "Alert rule",
  health_check: "Health check",
  uptime: "Uptime monitor",
  detector: "Detector",
};

/** What a latency Alert saw next to its Baseline, `p95 400 ms vs Baseline 120 ms`; null for any other. */
export function alertObserved(a: IncidentAlert): string | null {
  if (a.source.detector !== "latency_regression" || a.baseline == null) return null;
  return `p95 ${Math.round(a.value)} ms vs Baseline ${Math.round(a.baseline)} ms`;
}

/** What raised an Alert, for people. */
export const alertSourceLabel = (kind: IncidentAlert["source"]["kind"]): string => SOURCE_LABEL[kind];

/**
 * Where an Alert's source lives: the rule's editor, the project's health checks, or the monitored
 * app. Null once a rule is deleted.
 */
export function alertSourceHref(project: string, source: IncidentAlert["source"]): string | null {
  if (!source.id || source.kind === "detector") return null;
  switch (source.kind) {
    case "health_check":
      return healthChecksPath(project);
    case "uptime":
      return projectHref(project, "apps", encodeURIComponent(source.id));
    default:
      return ruleHref(project, source.id);
  }
}

/** Who or what did it. */
export function actorText(e: TimelineEntry): string {
  switch (e.actor.kind) {
    case "system":
      return "APILens";
    case "rule":
      return `Rule: ${e.actor.label}`;
    case "health_check":
      return `Health check: ${e.actor.label}`;
    case "uptime":
      return `Uptime monitor: ${e.actor.label}`;
    default:
      return e.actor.label;
  }
}

/** Seconds an Incident lasted, or has lasted so far at `now`. */
export function incidentDuration(i: Pick<IncidentSummary, "started_at" | "resolved_at">, now: number): number {
  const end = i.resolved_at ? Date.parse(i.resolved_at) : now;
  return Math.max(0, Math.round((end - Date.parse(i.started_at)) / 1000));
}

/** Minutes after its last Alert clears that an Incident resolves on its own (incidents.AutoResolveAfter). */
export const AUTO_RESOLVE_MINUTES = 10;

/**
 * When an unresolved Incident whose Alerts have all cleared resolves on its own, unless one fires
 * again; null while one fires or once it resolved.
 */
export function autoResolveAt(i: Pick<IncidentSummary, "state" | "clear_since">): number | null {
  if (i.state === "resolved" || !i.clear_since) return null;
  return Date.parse(i.clear_since) + AUTO_RESOLVE_MINUTES * 60_000;
}

/** Anonymous traffic is a high share of the failures from this share on. */
const ANONYMOUS_NUDGE_FROM = 0.5;

/** The nudge to report Consumers from the SDK when much of the failing traffic carries none, else null. */
export function anonymousNudge(anonymous: AnonymousTraffic): string | null {
  if (anonymous.failures === 0 || anonymous.share < ANONYMOUS_NUDGE_FROM) return null;
  return `${formatPercent(anonymous.share, { digits: 0 })} of the failures came from requests with no Consumer. Report Consumers from your SDK to see who was hurt.`;
}

export const DIMENSION_LABEL: Record<BreakdownDimensionKey, string> = {
  endpoint: "Endpoint",
  status: "Status code",
  message: "Response message",
  consumer: "Consumer",
  group: "Consumer group",
  release: "Release",
  instance: "App instance",
};

/** Confirm or reject for a response message of a Breakdown: only a 4xx message can be marked server-caused, and one with no Issue yet offers both. */
export function breakdownServerCausedActions(v: BreakdownValue): { label: string; to: "confirmed" | "rejected" }[] {
  if (!v.fingerprint || !v.app_id) return [];
  return serverCausedActions({ source: "response", status_code: v.status_code ?? 0, server_caused: v.server_caused ?? "suggested" });
}

export const SAMPLE_LABEL: Record<EvidenceRole, string> = { first: "First failing request", latest: "Latest failing request", worst: "Worst failing request" };

/** The Evidence schema version that began keeping each sample's Application logs. */
const LOGS_KEPT_FROM = 3;

/** Whether a bundle of this schema version kept its samples' Application logs. */
export const logsKept = (schemaVersion: number): boolean => schemaVersion >= LOGS_KEPT_FROM;

export const BEFORE_LOGS_NOTE = "Captured before Application logs were kept";

/** A kept log as the request drawer's Timeline reads a trace log (no payload: exceptions are the Diagnosis's). */
export const evidenceTraceLog = (l: EvidenceLog): TraceLog => ({ timestamp: l.timestamp, level: l.level, message: l.message, logger_name: l.logger_name, span_id: l.span_id, payload: "", attributes: l.attributes });

export interface EvidenceLink {
  label: string;
  href: string;
}

/**
 * Where an Incident's Evidence drills down to, all over the Incident's window: Explore with its
 * app and environment, the Errors page in its environment at the smallest range that holds the
 * start, the endpoint of the worst failing request, and the app. A link the Evidence cannot name
 * (no sample, an app that is not the project's) is left out.
 */
export function evidenceLinks(
  project: string,
  incident: Pick<IncidentSummary, "environment" | "started_at" | "resolved_at" | "apps">,
  evidence: Pick<IncidentEvidence, "samples">,
  apps: readonly Pick<NamedApp, "id" | "slug">[],
  now: number,
): EvidenceLink[] {
  const start = Date.parse(incident.started_at);
  const end = incident.resolved_at ? Date.parse(incident.resolved_at) : now;
  const range = rangeCovering(start, now);
  const window = { from: isoSecond(start), to: isoSecond(Math.ceil(end / 1000) * 1000) };
  const only = incident.apps?.length === 1 ? incident.apps[0].id : "";
  const links: EvidenceLink[] = [
    { label: "See the requests in Explore", href: exploreHref(project, { range, ...window, filters: { ...NO_FILTERS, env: incident.environment, app: only } }) },
    { label: "Open in Errors", href: errorsHref(project, { range, env: incident.environment }) },
  ];
  const worst = (evidence.samples ?? []).find((s) => s.role === "worst")?.request;
  if (worst?.method && worst.path) {
    links.push({ label: `Endpoint ${worst.method} ${worst.path}`, href: endpointHref(project, worst, { range, env: incident.environment, app: only, ...window }) });
  }
  const app = apps.find((a) => a.id === only);
  if (app) links.push({ label: "Open the app", href: appHref(project, app.slug) });
  return links;
}

/**
 * The requests that had one breakdown value, in Explore over the Incident's window: an endpoint
 * (`POST /orders`), a status code, a Consumer or a Consumer group. Null for a dimension Explore
 * cannot filter on (response message, release, app instance).
 */
export function breakdownHref(
  project: string,
  incident: Pick<IncidentSummary, "environment" | "started_at" | "resolved_at" | "apps">,
  dimension: BreakdownDimensionKey,
  value: string,
  now: number,
): string | null {
  const narrow: Partial<typeof NO_FILTERS> | null =
    dimension === "endpoint" && / /.test(value)
      ? { method: value.slice(0, value.indexOf(" ")), path: value.slice(value.indexOf(" ") + 1) }
      : dimension === "status" && /^\d{3}$/.test(value)
        ? { status: value }
        : dimension === "consumer"
          ? { consumer_id: value }
          : dimension === "group"
            ? { consumer_group: value }
            : null;
  if (!narrow) return null;
  const start = Date.parse(incident.started_at);
  const end = incident.resolved_at ? Date.parse(incident.resolved_at) : now;
  const app = incident.apps?.length === 1 ? incident.apps[0].id : "";
  return exploreHref(project, {
    range: rangeCovering(start, now),
    from: isoSecond(start),
    to: isoSecond(Math.ceil(end / 1000) * 1000),
    filters: { ...NO_FILTERS, env: incident.environment, app, ...narrow },
  });
}

/**
 * Who to suggest as an unassigned Incident's owner: the project member who wrote a suspect
 * commit, matched by name (a commit names its author, not an account), with that commit. The
 * first suspect commit whose author is a member wins; null when none is.
 */
export function suggestedOwner(evidence: Pick<IncidentEvidence, "diagnosis"> | null, members: readonly { user_id: string; name: string }[]): { member: { user_id: string; name: string }; commit: SuspectCommit } | null {
  const suspects = evidence?.diagnosis?.code.suspects;
  if (suspects?.state !== "found") return null;
  const key = (n: string) => n.trim().toLowerCase();
  for (const commit of suspects.commits) {
    const member = members.find((m) => key(m.name) !== "" && key(m.name) === key(commit.author));
    if (member) return { member, commit };
  }
  return null;
}

/** How much of a minute's traffic failed, as the minute strip shades it. */
export type StripLevel = "none" | "ok" | "low" | "mid" | "high";

/** The most cells the minute strip draws; a longer curve is summed into wider cells. */
export const STRIP_MAX_CELLS = 90;

const stripLevel = (failures: number, requests: number): StripLevel => {
  if (requests === 0) return "none";
  const rate = failures / requests;
  return rate < 0.01 ? "ok" : rate < 0.05 ? "low" : rate < 0.2 ? "mid" : "high";
};

/** The minute strip's cells: each a minute (or a run of minutes past STRIP_MAX_CELLS), its counts, failure rate and shade. */
export function stripCells(points: readonly CurvePoint[]): { t: string; requests: number; failures: number; rate: number; level: StripLevel }[] {
  const size = Math.max(1, Math.ceil(points.length / STRIP_MAX_CELLS));
  const cells = [];
  for (let i = 0; i < points.length; i += size) {
    const run = points.slice(i, i + size);
    const requests = run.reduce((n, p) => n + p.requests, 0);
    const failures = run.reduce((n, p) => n + p.failures, 0);
    cells.push({ t: run[0].t, requests, failures, rate: requests ? failures / requests : 0, level: stripLevel(failures, requests) });
  }
  return cells;
}

/** The metric curve of one window as chart geometry: x from the window's ends, y from 0 to its highest request count. */
export interface CurveShape {
  requests: string;
  failures: string;
  bands: { x: number; width: number; alertId: string; name: string }[];
  max: number;
}

/** `points` of a polyline for a curve window drawn in `width` x `height`, with the Alert bands that overlap it. */
export function curveShape(w: Pick<CurveWindow, "from" | "to" | "points">, bands: IncidentEvidence["curve"]["alert_bands"], width: number, height: number): CurveShape {
  const from = Date.parse(w.from);
  const span = Math.max(1, Date.parse(w.to) - from);
  const points: CurvePoint[] = w.points ?? [];
  const max = Math.max(1, ...points.map((p) => p.requests));
  const x = (ms: number) => Math.min(width, Math.max(0, ((ms - from) / span) * width));
  const line = (value: (p: CurvePoint) => number) => points.map((p) => `${x(Date.parse(p.t)).toFixed(1)},${(height - (value(p) / max) * height).toFixed(1)}`).join(" ");
  const to = Date.parse(w.to);
  return {
    requests: line((p) => p.requests),
    failures: line((p) => p.failures),
    max,
    bands: (bands ?? [])
      .map((b) => ({ start: Date.parse(b.start), end: b.end ? Date.parse(b.end) : to, alertId: b.alert_id, name: b.name }))
      .filter((b) => b.end >= from && b.start <= to)
      .map((b) => ({ x: x(b.start), width: Math.max(2, x(b.end) - x(b.start)), alertId: b.alertId, name: b.name })),
  };
}

/**
 * The facts the incident page opens with, read once so every part of the page agrees: how many
 * requests failed (the breakdown's own total, else the incident window of the curve), on how many
 * endpoints, what they answered, and who was hit. A field is null when nothing says it yet.
 */
export function incidentFacts(breakdowns: Pick<IncidentBreakdowns, "computed" | "dimensions"> | null, impact: Pick<IncidentImpact, "consumers" | "endpoints" | "anonymous"> | null, curveFailures: number | null) {
  const dims = breakdowns?.computed ? (breakdowns.dimensions ?? []) : [];
  const values = (key: BreakdownDimensionKey) => dims.find((d) => d.dimension === key)?.values ?? [];
  const sum = (key: BreakdownDimensionKey) => values(key).reduce((n, v) => n + v.failures, 0);
  const counted = sum("status") || sum("endpoint");
  const status = values("status")[0] ?? null;
  const endpoints = impact ? (impact.endpoints ?? []).length : values("endpoint").length || null;
  return {
    failures: counted > 0 ? counted : curveFailures,
    endpoints,
    status: status ? { label: status.label, share: status.failure_share } : null,
    consumers: impact ? (impact.consumers ?? []).length : null,
    anonymousShare: impact && impact.anonymous.failures > 0 ? impact.anonymous.share : null,
  };
}

/**
 * The dimensions worth reading: one whose top value holds every failure is a shared trait (`common`,
 * said once), one with a spread is a breakdown (`split`, its top values). Empty dimensions drop.
 */
export function splitDimensions(dimensions: IncidentBreakdowns["dimensions"], top = 5) {
  const common: { dimension: BreakdownDimensionKey; value: BreakdownValue }[] = [];
  const split: { dimension: BreakdownDimensionKey; values: BreakdownValue[] }[] = [];
  for (const d of dimensions ?? []) {
    const vs = d.values ?? [];
    if (vs.length === 0) continue;
    if (vs.length === 1 || vs[0].failure_share >= 0.999) common.push({ dimension: d.dimension, value: vs[0] });
    else split.push({ dimension: d.dimension, values: vs.slice(0, top) });
  }
  return { common, split };
}

/**
 * An Incident's title as the page shows it: without the endpoint count it was named with (`· 1
 * endpoint`), which is frozen at open and soon disagrees with the live count shown beside it.
 */
export function incidentTitle(title: string): string {
  return title.replace(/\s*·\s*\d+ endpoints?$/, "");
}
