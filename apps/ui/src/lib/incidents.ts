// Incidents (ADR 0012): the pure helpers of the Incidents list and detail pages.
import { ruleHref } from "./alerts";
import { formatPercent } from "./format";
import { healthChecksPath } from "./health-checks";
import type { AnonymousTraffic, BreakdownDimensionKey, BreakdownValue, IncidentAlert, IncidentState, IncidentSummary, TimelineEntry } from "./identity";
import { serverCausedActions } from "./issues";
import { projectHref } from "./routes";

export const STATE_LABEL: Record<IncidentState, string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };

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
      return firing > 0 ? `Incident resolved with ${firing} ${firing === 1 ? "alert" : "alerts"} still firing` : "Incident resolved";
    }
    case "acknowledged":
      return "Incident acknowledged";
    case "reopened":
      return "Incident reopened";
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
      return `Severity ${e.payload.by === "user" ? "set" : "raised"} from ${capitalised(e.payload.from)} to ${capitalised(e.payload.to)}`;
    case "link_added":
      return `Linked ${linkLabel(e)}`;
    case "link_removed":
      return `Removed link ${linkLabel(e)}`;
    case "notification_sent":
      return `Notified ${channelName(e)}`;
    case "notification_failed":
      return `Notification to ${channelName(e)} failed`;
    case "not_notified":
      return "Not notified: non-production";
    case "mute_active":
      return "Mute active: not notified";
  }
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
