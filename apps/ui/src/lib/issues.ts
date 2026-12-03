// The Errors page's Issues (Incidents ticket 11): exceptions grouped by Fingerprint. Pure helpers
// (URL state, labels), unit-tested in issues.test.ts.
import type { IssueEnvironment, IssueRange, IssueSummary } from "./identity";
import { projectHref } from "./routes";

export const ISSUE_RANGES: readonly IssueRange[] = ["1h", "6h", "24h", "7d", "30d"];
export const ISSUE_RANGE_LABEL: Record<IssueRange, string> = { "1h": "1 hour", "6h": "6 hours", "24h": "24 hours", "7d": "7 days", "30d": "30 days" };
export const DEFAULT_ISSUE_RANGE: IssueRange = "7d";

export const ISSUE_STATUSES = ["unresolved", "resolved", "ignored"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export const ISSUE_SORTS = ["last_seen", "occurrences"] as const;
export type IssueSort = (typeof ISSUE_SORTS)[number];

export const ISSUES_LOAD_FAILED = "The issues could not be loaded.";
export const ISSUE_LOAD_FAILED = "This issue could not be loaded.";

/** The list's state, all of it in the URL: `?range=&env=&status=&sort=`. An empty env or status means all. */
export interface IssuesQuery {
  range: IssueRange;
  env: string;
  status: IssueStatus | "";
  sort: IssueSort;
}

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Reads the URL's state; anything unknown falls back to the default. */
export function parseIssuesQuery(raw: Raw): IssuesQuery {
  const range = one(raw.range);
  const status = one(raw.status);
  const sort = one(raw.sort);
  return {
    range: (ISSUE_RANGES as readonly string[]).includes(range) ? (range as IssueRange) : DEFAULT_ISSUE_RANGE,
    env: one(raw.env).slice(0, 64),
    status: (ISSUE_STATUSES as readonly string[]).includes(status) ? (status as IssueStatus) : "",
    sort: (ISSUE_SORTS as readonly string[]).includes(sort) ? (sort as IssueSort) : "last_seen",
  };
}

function search(q: Partial<IssuesQuery>, keep: Partial<IssuesQuery> = {}): string {
  const merged = { ...q, ...keep };
  const p = new URLSearchParams();
  if (merged.range && merged.range !== DEFAULT_ISSUE_RANGE) p.set("range", merged.range);
  if (merged.env) p.set("env", merged.env);
  if (merged.status) p.set("status", merged.status);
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
