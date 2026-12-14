import { formatPercent } from "@/lib/format";
import type { IncidentRelease, ReleaseHealthReason } from "@/lib/identity";

/**
 * The release an Incident is blamed on (ADR 0026), as the incident page's cause block says it:
 * "Started 10 min after v2.41.1", what was compared, and one row per signal that made the
 * bad-release check judge it faulty.
 */

/** The release's page (the Releases view). */
export const releaseDetailHref = (project: string, id: string): string => `/project/${encodeURIComponent(project)}/releases/${encodeURIComponent(id)}`;

/** `10 min`, `1 h`, `2 h 5 min`, `3 d`: a whole-minute gap in plain words. */
export function minutesText(minutes: number): string {
  const m = Math.max(0, Math.floor(minutes));
  if (m < 60) return `${m} min`;
  if (m < 24 * 60) {
    const h = Math.floor(m / 60);
    const rest = m % 60;
    return rest === 0 ? `${h} h` : `${h} h ${rest} min`;
  }
  return `${Math.floor(m / (24 * 60))} d`;
}

/** `Started 10 min after v2.41.1`; `Started within a minute of v2.41.1` for a gap under a minute. */
export function releaseCauseHeading(r: Pick<IncidentRelease, "minutes_after" | "version">): string {
  return r.minutes_after < 1 ? `Started within a minute of ${r.version}` : `Started ${minutesText(r.minutes_after)} after ${r.version}`;
}

/**
 * `checkout-api · production · deployed Dec 14, 03:02 · compared with v2.41.0 over the same 1,200 requests`.
 * `when` formats a timestamp; `first seen` stands in when no deploy was reported.
 */
export function releaseCauseLine(r: IncidentRelease, app: string | null, when: (iso: string) => string): string {
  const parts: string[] = [];
  if (app) parts.push(app);
  parts.push(r.environment);
  parts.push(r.first_deploy_at ? `deployed ${when(r.first_deploy_at)}` : `first seen ${when(r.first_seen)}`);
  if (r.previous) {
    const over = r.requests > 0 ? ` over the same ${r.requests.toLocaleString("en-US")} requests` : "";
    parts.push(`compared with ${r.previous.version}${over}`);
  }
  return parts.join(" · ");
}

/** One row of the before/after table. */
export interface ReasonRow {
  key: string;
  signal: string;
  before: string;
  after: string;
  rule: string;
  /** The after value is a failure (every faulty signal is); latency only watches. */
  failed: boolean;
}

function value(v: number | null, unit: ReleaseHealthReason["unit"]): string {
  if (v === null) return "–";
  switch (unit) {
    case "rate":
      return formatPercent(v);
    case "events":
      return `${v.toLocaleString("en-US")} ${v === 1 ? "event" : "events"}`;
    case "ms":
      return `${Math.round(v)} ms`;
  }
}

/** The signal's name in the table: the endpoint and exception reasons name what they are about. */
function signal(r: ReleaseHealthReason): string {
  switch (r.kind) {
    case "server_errors":
      return "5xx rate";
    case "new_exception":
      return `New error ${r.title || r.fingerprint || ""}`.trim();
    case "endpoint":
      return `${r.endpoint ?? ""} failures`.trim();
    case "latency":
      return "p95 latency";
  }
}

/** The before/after rows of the cause block, in the order the check gave them. */
export function reasonRows(reasons: readonly ReleaseHealthReason[] | null | undefined): ReasonRow[] {
  return (reasons ?? []).map((r, i) => ({
    key: `${r.kind}:${r.endpoint ?? r.fingerprint ?? ""}:${i}`,
    signal: signal(r),
    before: value(r.before, r.unit),
    after: value(r.after, r.unit),
    rule: r.rule,
    failed: r.kind !== "latency",
  }));
}
