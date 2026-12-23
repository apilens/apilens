import Link from "next/link";
import { formatAgo } from "@/lib/first-data";
import type { IssueList, IssueSummary } from "@/lib/identity";
import {
  ISSUES_LOAD_FAILED,
  ISSUE_RANGES,
  ISSUE_RANGE_LABEL,
  ISSUE_SORTS,
  ISSUE_SOURCES,
  ISSUE_SOURCE_LABEL,
  ISSUE_STATUSES,
  ISSUE_STATUS_LABEL,
  type IssuesQuery,
  environmentsText,
  issueHref,
  issuesHref,
  serverCausedLabel,
} from "@/lib/issues";
import { formatCount } from "@/lib/first-data";
import { PageHeader } from "../page-header";
import { IssueActions } from "./issue-actions";
import { EmptyState, ErrorState } from "../states";
import { Sparkline } from "../traffic/charts";
import "../traffic/traffic.css";
import "./issues.css";

const SORT_LABEL = { last_seen: "Last seen", occurrences: "Occurrences" } as const;
const STATUS_LABEL = ISSUE_STATUS_LABEL;

/** Status badges: the Regression flag, and Resolved or Ignored. Unresolved Issues carry none unless they regressed. */
function Badges({ issue }: { issue: Pick<IssueSummary, "status" | "regressed" | "regressed_at" | "server_caused"> }) {
  return (
    <>
      {issue.server_caused ? <span className={`ah-badge is-badge ah-badge--server-${issue.server_caused}`}>{serverCausedLabel(issue.server_caused)}</span> : null}
      {issue.regressed ? (
        <span className="ah-badge is-badge ah-badge--regression" title={issue.regressed_at ? `Came back ${issue.regressed_at}` : undefined}>
          Regression
        </span>
      ) : null}
      {issue.status !== "unresolved" ? <span className={`ah-badge is-badge ah-badge--${issue.status}`}>{STATUS_LABEL[issue.status]}</span> : null}
    </>
  );
}

function Choices<T extends string>({ label, current, options, href }: { label: string; current: T | ""; options: readonly { value: T | ""; text: string }[]; href: (v: T | "") => string }) {
  return (
    <nav className="is-choices" aria-label={label}>
      {options.map((o) => (
        <Link key={o.value} href={href(o.value)} aria-current={o.value === current ? "true" : undefined}>
          {o.text}
        </Link>
      ))}
    </nav>
  );
}

/**
 * `/project/<project>/errors` (Incidents ticket 11): the project's Issues, exceptions grouped by
 * Fingerprint, one per app across environments. Per Issue: title and culprit, app, an occurrence
 * sparkline, first and last seen, environments and affected consumers. State is in the URL.
 */
export function IssuesView({ project, query: q, list, environments, now }: { project: string; query: IssuesQuery; list: IssueList | null; environments: readonly string[]; now: number }) {
  return (
    <div className="page is">
      <PageHeader title="Errors" lead="Exceptions and error responses grouped into issues, one per app across environments." />
      <div className="is-filters">
        <Choices label="Status" current={q.status} href={(v) => issuesHref(project, q, { status: v })} options={[{ value: "", text: "All" }, ...ISSUE_STATUSES.map((s) => ({ value: s, text: STATUS_LABEL[s] }))]} />
        <Choices label="Source" current={q.source} href={(v) => issuesHref(project, q, { source: v })} options={[{ value: "", text: "All sources" }, ...ISSUE_SOURCES.map((s) => ({ value: s, text: ISSUE_SOURCE_LABEL[s] }))]} />
        <Choices label="Environment" current={q.env} href={(v) => issuesHref(project, q, { env: v })} options={[{ value: "", text: "All environments" }, ...environments.map((e) => ({ value: e, text: e }))]} />
        <Choices label="Range" current={q.range} href={(v) => issuesHref(project, q, { range: v || q.range })} options={ISSUE_RANGES.map((r) => ({ value: r, text: ISSUE_RANGE_LABEL[r] }))} />
        <Choices label="Sort" current={q.sort} href={(v) => issuesHref(project, q, { sort: v || q.sort })} options={ISSUE_SORTS.map((s) => ({ value: s, text: SORT_LABEL[s] }))} />
      </div>
      {list === null ? (
        <ErrorState text={ISSUES_LOAD_FAILED} href={issuesHref(project, q)} />
      ) : list.issues.length === 0 ? (
        <EmptyState>No issues in the last {ISSUE_RANGE_LABEL[q.range]}. Exceptions your app raises and server-side error responses show up here, grouped into issues.</EmptyState>
      ) : (
        <table className="is-table">
          <caption className="is-sr">Issues</caption>
          <thead>
            <tr>
              <th scope="col">Issue</th>
              <th scope="col">Occurrences</th>
              <th scope="col">Environments</th>
              <th scope="col">First seen</th>
              <th scope="col">Last seen</th>
              <th scope="col">Consumers</th>
              <th scope="col" className="is-sr">
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {list.issues.map((i) => (
              <IssueRow key={i.id} project={project} q={q} issue={i} now={now} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function IssueRow({ project, q, issue, now }: { project: string; q: IssuesQuery; issue: IssueSummary; now: number }) {
  return (
    <tr>
      <th scope="row" className="is-title">
        <Link href={issueHref(project, issue.id, q)}>{issue.title}</Link>
        <Badges issue={issue} />
        <span className="is-culprit">
          {issue.culprit} · {issue.app_name}
        </span>
        {issue.example ? <span className="is-culprit">Example: {issue.example}</span> : null}
      </th>
      <td className="is-count">
        <Sparkline values={issue.series} />
        <span>{formatCount(issue.occurrences)}</span>
      </td>
      <td>{environmentsText(issue.environments)}</td>
      <td title={issue.first_seen}>{formatAgo(issue.first_seen, now)}</td>
      <td title={issue.last_seen}>{formatAgo(issue.last_seen, now)}</td>
      <td>{formatCount(issue.affected_consumers)}</td>
      <td>
        <IssueActions project={project} issue={issue} />
      </td>
    </tr>
  );
}

export { IssueDetailView } from "./issue-detail";
