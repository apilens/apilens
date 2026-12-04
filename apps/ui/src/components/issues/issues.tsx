import Link from "next/link";
import { incidentHref } from "@/lib/alerts";
import { formatAgo } from "@/lib/first-data";
import type { IssueDetail, IssueList, IssueSample, IssueSummary } from "@/lib/identity";
import {
  ISSUES_LOAD_FAILED,
  ISSUE_LOAD_FAILED,
  ISSUE_RANGES,
  ISSUE_RANGE_LABEL,
  ISSUE_SORTS,
  ISSUE_SOURCES,
  ISSUE_SOURCE_LABEL,
  ISSUE_STATUSES,
  ISSUE_STATUS_LABEL,
  type IssuesQuery,
  environmentsText,
  issueHistory,
  issueHref,
  issuesHref,
  serverCausedLabel,
} from "@/lib/issues";
import { formatCount } from "@/lib/first-data";
import { ExternalLinks } from "../external-links";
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
      {issue.server_caused ? <span className={`is-badge is-badge--server-${issue.server_caused}`}>{serverCausedLabel(issue.server_caused)}</span> : null}
      {issue.regressed ? (
        <span className="is-badge is-badge--regression" title={issue.regressed_at ? `Came back ${issue.regressed_at}` : undefined}>
          Regression
        </span>
      ) : null}
      {issue.status !== "unresolved" ? <span className={`is-badge is-badge--${issue.status}`}>{STATUS_LABEL[issue.status]}</span> : null}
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

/**
 * `/project/<project>/errors/<issue>`: occurrences over time, counts per environment, affected
 * consumers, and the latest sample events with their stack trace and the request that raised them.
 */
export function IssueDetailView({ project, query: q, issue, now }: { project: string; query: IssuesQuery; issue: IssueDetail | null; now: number }) {
  const back = issuesHref(project, q);
  if (issue === null) {
    return (
      <div className="page is">
        <PageHeader title="Issue" />
        <ErrorState text={ISSUE_LOAD_FAILED} href={back} />
      </div>
    );
  }
  const history = issueHistory(issue);
  return (
    <div className="page is">
      <PageHeader title={issue.title} lead={`${issue.culprit} · ${issue.app_name}`} />
      <p>
        <Link href={back}>All issues</Link>
      </p>
      <div className="is-status" aria-label="Triage">
        <Badges issue={issue} />
        {history ? (
          <span>
            {STATUS_LABEL[issue.status]} by {history.who} <span title={history.at}>{formatAgo(history.at, now)}</span>
          </span>
        ) : null}
        <IssueActions project={project} issue={issue} />
      </div>
      <dl className="is-facts">
        {issue.source === "response" ? (
          <div>
            <dt>Status</dt>
            <dd>{issue.status_code}</dd>
          </div>
        ) : null}
        {issue.example ? (
          <div>
            <dt>Example message</dt>
            <dd>{issue.example}</dd>
          </div>
        ) : null}
        <div>
          <dt>Occurrences</dt>
          <dd>{formatCount(issue.occurrences)}</dd>
        </div>
        <div>
          <dt>Affected consumers</dt>
          <dd>{formatCount(issue.affected_consumers)}</dd>
        </div>
        <div>
          <dt>First seen</dt>
          <dd title={issue.first_seen}>{formatAgo(issue.first_seen, now)}</dd>
        </div>
        <div>
          <dt>Last seen</dt>
          <dd title={issue.last_seen}>{formatAgo(issue.last_seen, now)}</dd>
        </div>
      </dl>
      <section aria-label="Occurrences over time" className="is-chart">
        <h2>Occurrences in the last {ISSUE_RANGE_LABEL[q.range]}</h2>
        <Sparkline values={issue.series} />
      </section>
      <section aria-label="Environments">
        <h2>Environments</h2>
        <table className="is-table">
          <thead>
            <tr>
              <th scope="col">Environment</th>
              <th scope="col">In range</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {issue.environments.map((e) => (
              <tr key={e.name}>
                <th scope="row">{e.name}</th>
                <td>{formatCount(e.range_occurrences)}</td>
                <td>{formatCount(e.occurrences)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {(issue.incidents ?? []).length > 0 && (
        <section aria-label="Incidents">
          <h2>Incidents</h2>
          <ul className="is-incidents">
            {(issue.incidents ?? []).map((i) => (
              <li key={i.id}>
                <Link href={incidentHref(project, i.ref)}>
                  {i.reference} {i.title}
                </Link>
                <span className="is-incidents__role">{i.role === "cause" ? "Cause" : "Related"}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ExternalLinks project={project} target={{ kind: "issue", id: issue.id }} links={issue.links} />
      {issue.source === "response" ? null : (
        <section aria-label="Sample events">
          <h2>Sample events</h2>
          {issue.samples.length === 0 ? <EmptyState>No events in this range.</EmptyState> : issue.samples.map((s) => <Sample key={`${s.timestamp}-${s.trace_id}-${s.message}`} sample={s} now={now} />)}
        </section>
      )}
    </div>
  );
}

function Sample({ sample: s, now }: { sample: IssueSample; now: number }) {
  return (
    <article className="is-sample">
      <header>
        <strong>{s.message}</strong>
        <span title={s.timestamp}>
          {formatAgo(s.timestamp, now)} · {s.environment}
          {s.release ? ` · ${s.release}` : ""}
        </span>
      </header>
      <p className="is-request">
        Raised by{" "}
        <code>
          {s.request.method} {s.request.path}
        </code>{" "}
        ({s.request.status_code})
        {s.request.consumer_id ? ` for ${s.request.consumer_id}` : ""}
        {s.trace_id ? <> · trace <code>{s.trace_id}</code></> : null}
      </p>
      {s.stack_trace ? <pre className="is-stack">{s.stack_trace}</pre> : null}
    </article>
  );
}
