// The Errors page's Issues (Incidents ticket 11): exceptions grouped by Fingerprint. Pure helpers
// (URL state, labels), unit-tested in issues.test.ts.
import type { IssueEnvironment, IssueRange, IssueSummary, PerformanceDetector } from "./identity";
import { projectHref } from "./routes";

export const ISSUE_RANGES: readonly IssueRange[] = ["1h", "6h", "24h", "7d", "30d"];
export const ISSUE_RANGE_LABEL: Record<IssueRange, string> = { "1h": "1 hour", "6h": "6 hours", "24h": "24 hours", "7d": "7 days", "30d": "30 days" };
export const DEFAULT_ISSUE_RANGE: IssueRange = "7d";

export const ISSUE_STATUSES = ["unresolved", "resolved", "ignored"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export const ISSUE_SORTS = ["last_seen", "occurrences"] as const;
export type IssueSort = (typeof ISSUE_SORTS)[number];

export const ISSUE_SOURCES = ["exception", "response", "performance"] as const;
export type IssueSource = (typeof ISSUE_SOURCES)[number];
export const ISSUE_SOURCE_LABEL: Record<IssueSource, string> = { exception: "Exceptions", response: "Error responses", performance: "Performance" };

/** What each performance detector finds, as people read it (ADR 0018). */
export const DETECTOR_LABEL: Record<PerformanceDetector, string> = {
  n_plus_one_query: "N+1 query",
  slow_query: "Slow query",
  repeated_http_call: "Repeated outbound call",
};

/** A detector's label; one this build does not know reads as a performance issue. */
export function detectorLabel(detector: string | undefined): string {
  return DETECTOR_LABEL[detector as PerformanceDetector] ?? "Performance issue";
}

/** The header's kind of an Issue: `Exception`, `Error response 412`, or a performance Issue's detector. */
export function issueKind(i: Pick<IssueSummary, "source" | "status_code" | "detector">): string {
  if (i.source === "performance") return detectorLabel(i.detector);
  if (i.source === "response") return `Error response${i.status_code ? ` ${i.status_code}` : ""}`;
  return "Exception";
}

/** Said wherever a performance Issue's count shows: it is a count of stored traces, not of all traffic. */
export const PERFORMANCE_COUNT_NOTE = "Occurrences are counted in stored traces only. Traces that were sampled out are not looked at, so the real number can be higher.";

/** `12 calls`, `1 call`: how often the offender ran in one trace. */
export function callsText(calls: number): string {
  return `${calls.toLocaleString("en-US")} ${calls === 1 ? "call" : "calls"}`;
}

/** One trace's page with a span opened in its waterfall; without a span id, the trace alone. */
export function traceSpanHref(project: string, traceId: string, spanId: string): string {
  const base = projectHref(project, "traces", encodeURIComponent(traceId));
  return /^[0-9a-f]{16}$/.test(spanId) ? `${base}?span=${spanId}` : base;
}

/** A trace's findings by the span they sit on, in the order the trace gave them. */
export function findingsBySpan<F extends { span_id: string }>(findings: readonly F[] | null | undefined): Map<string, F[]> {
  const out = new Map<string, F[]>();
  for (const f of findings ?? []) {
    const at = out.get(f.span_id);
    if (at) at.push(f);
    else out.set(f.span_id, [f]);
  }
  return out;
}

export type ServerCaused = "suggested" | "confirmed" | "rejected";

export const ISSUE_STATUS_LABEL: Record<IssueStatus, string> = { unresolved: "Unresolved", resolved: "Resolved", ignored: "Archived" };

/** The triage actions an Issue in `status` offers: the button text and the status it moves to. */
export function issueActions(status: IssueStatus): { label: string; to: IssueStatus }[] {
  switch (status) {
    case "unresolved":
      return [{ label: "Resolve", to: "resolved" }, { label: "Archive", to: "ignored" }];
    case "resolved":
      return [{ label: "Unresolve", to: "unresolved" }, { label: "Archive", to: "ignored" }];
    case "ignored":
      return [{ label: "Unarchive", to: "unresolved" }];
  }
}

/** Confirm or reject: what a 4xx response Issue offers by its server-caused state; nothing for exceptions and 5xx responses. */
export function serverCausedActions(i: Pick<IssueSummary, "source" | "status_code" | "server_caused">): { label: string; to: "confirmed" | "rejected" }[] {
  if (i.source !== "response" || !i.server_caused || (i.status_code ?? 0) >= 500) return [];
  const confirm = { label: "Confirm server-caused", to: "confirmed" } as const;
  const reject = { label: "Reject server-caused", to: "rejected" } as const;
  return i.server_caused === "confirmed" ? [reject] : i.server_caused === "rejected" ? [confirm] : [confirm, reject];
}

/** The badge text of a 4xx response Issue's server-caused state. */
export function serverCausedLabel(s: ServerCaused): string {
  return s === "suggested" ? "Server-caused (suggested)" : s === "confirmed" ? "Server-caused" : "Client error";
}

/** Who resolved or ignored an Issue and when, by the Issue's current status; null for an unresolved one. */
export function issueHistory(i: Pick<IssueSummary, "status" | "resolved_at" | "resolved_by" | "ignored_at" | "ignored_by">): { who: string; at: string } | null {
  if (i.status === "resolved" && i.resolved_at) return { who: i.resolved_by === "system" ? "the system, after 14 days without an occurrence" : (i.resolved_by ?? ""), at: i.resolved_at };
  if (i.status === "ignored" && i.ignored_at) return { who: i.ignored_by ?? "", at: i.ignored_at };
  return null;
}

/** The sentence a failed triage action shows, by error code. */
export function issueActionError(code: string | undefined): string {
  switch (code) {
    case "validation_failed":
      return "Only a 4xx response can be marked as server-caused.";
    case "forbidden":
      return "Only editors and admins can resolve or ignore issues.";
    case "not_found":
      return "That issue no longer exists. Reload the page to see the current issues.";
    case "authz_unavailable":
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}

export const ISSUES_LOAD_FAILED = "The issues could not be loaded.";
export const ISSUE_LOAD_FAILED = "This issue could not be loaded.";

/** The list's state, all of it in the URL: `?range=&env=&status=&source=&sort=`. An empty env, status or source means all. */
export interface IssuesQuery {
  range: IssueRange;
  env: string;
  status: IssueStatus | "";
  source: IssueSource | "";
  sort: IssueSort;
}

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Reads the URL's state; anything unknown falls back to the default. */
export function parseIssuesQuery(raw: Raw): IssuesQuery {
  const range = one(raw.range);
  const status = one(raw.status);
  const sort = one(raw.sort);
  const source = one(raw.source);
  return {
    range: (ISSUE_RANGES as readonly string[]).includes(range) ? (range as IssueRange) : DEFAULT_ISSUE_RANGE,
    env: one(raw.env).slice(0, 64),
    status: (ISSUE_STATUSES as readonly string[]).includes(status) ? (status as IssueStatus) : "",
    source: (ISSUE_SOURCES as readonly string[]).includes(source) ? (source as IssueSource) : "",
    sort: (ISSUE_SORTS as readonly string[]).includes(sort) ? (sort as IssueSort) : "last_seen",
  };
}

function search(q: Partial<IssuesQuery>, keep: Partial<IssuesQuery> = {}): string {
  const merged = { ...q, ...keep };
  const p = new URLSearchParams();
  if (merged.range && merged.range !== DEFAULT_ISSUE_RANGE) p.set("range", merged.range);
  if (merged.env) p.set("env", merged.env);
  if (merged.status) p.set("status", merged.status);
  if (merged.source) p.set("source", merged.source);
  if (merged.sort && merged.sort !== "last_seen") p.set("sort", merged.sort);
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** The Errors list with `change` applied to `q`. */
export function issuesHref(project: string, q: IssuesQuery, change: Partial<IssuesQuery> = {}): string {
  return `${projectHref(project, "errors")}${search(q, change)}`;
}

/** One Issue's page, keeping the list's range and environment. */
export function issueHref(project: string, id: string, q: Pick<IssuesQuery, "range" | "env">): string {
  return `${projectHref(project, "errors")}/${encodeURIComponent(id)}${search(q)}`;
}

/** `production 12 · staging 3`: the Issue's lifetime occurrences per environment. */
export function environmentsText(envs: readonly IssueEnvironment[]): string {
  return envs.map((e) => `${e.name} ${e.occurrences.toLocaleString("en-US")}`).join(" · ");
}

/** The sparkline's hover points: each bucket's time and its count. */
export function seriesPoints(issue: Pick<IssueSummary, "series">, buckets: readonly string[]): { ts: string; text: string }[] {
  return issue.series.map((n, i) => ({ ts: buckets[i] ?? "", text: n.toLocaleString("en-US") }));
}
