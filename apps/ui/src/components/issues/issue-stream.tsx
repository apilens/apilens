import Link from "next/link";
import { formatAgo, formatCount } from "@/lib/first-data";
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
import { regressionText, resolutionShort } from "@/lib/issue-releases";
import { ErrorState } from "../states";
import { StreamChoice, StreamHead, StreamSegments, StreamSpark, StreamTabs } from "../stream/stream";
import { IssueActions } from "./issue-actions";
import "./issues.css";

const SORT_LABEL = { last_seen: "Last seen", occurrences: "Events" } as const;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Where an Issue stands for triage: New for its first week, Regressed when it came back, else Ongoing; Resolved and Archived as set. */
export function issueState(i: Pick<IssueSummary, "status" | "regressed" | "first_seen">, now: number): { label: string; tone: string } {
  if (i.status === "resolved") return { label: "Resolved", tone: "st-chip--ok" };
  if (i.status === "ignored") return { label: ISSUE_STATUS_LABEL.ignored, tone: "" };
  if (i.regressed) return { label: "Regressed", tone: "st-chip--error" };
  if (now - Date.parse(i.first_seen) < WEEK_MS) return { label: "New", tone: "st-chip--accent" };
  return { label: "Ongoing", tone: "" };
}

/** `RuntimeError: cannot load order 42` as its type and its message, so the type can lead in bold. */
export function splitTitle(title: string): { type: string; message: string } {
  const i = title.indexOf(": ");
  if (i <= 0 || i > 80) return { type: title, message: "" };
  return { type: title.slice(0, i), message: title.slice(i + 2) };
}

/**
 * `/project/<project>/errors`: the project's Issues as a stream, exceptions and error responses
 * grouped by Fingerprint, one per app across environments. Status tabs with sort at their right;
 * source, environment and range beside the title. One row per Issue: its type and message, then
 * a quiet line of state, where it was raised, app and environment; when it was last seen and how
 * old it is; its events over the range as bars; the count and the consumers it hit. Resolve and
 * Archive show on hover or focus. State is in the URL.
 */
export function IssuesView({ project, query: q, list, environments, now }: { project: string; query: IssuesQuery; list: IssueList | null; environments: readonly string[]; now: number }) {
  const statusTabs: { value: IssuesQuery["status"]; text: string }[] = [{ value: "", text: "All" }, ...ISSUE_STATUSES.map((s) => ({ value: s, text: ISSUE_STATUS_LABEL[s] }))];
  return (
    <div className="page st">
      <StreamHead
        title="Errors"
        count={list?.issues.length}
        actions={
          <>
            <StreamChoice label="Source" options={[{ key: "", text: "All", href: issuesHref(project, q, { source: "" }), current: q.source === "" }, ...ISSUE_SOURCES.map((s) => ({ key: s, text: ISSUE_SOURCE_LABEL[s], href: issuesHref(project, q, { source: s }), current: q.source === s }))]} />
            {environments.length > 0 ? <StreamChoice label="Environment" options={[{ key: "", text: "All", href: issuesHref(project, q, { env: "" }), current: q.env === "" }, ...environments.map((e) => ({ key: e, text: e, href: issuesHref(project, q, { env: e }), current: q.env === e }))]} /> : null}
            <StreamSegments label="Range" options={ISSUE_RANGES.map((r) => ({ key: r, text: r, href: issuesHref(project, q, { range: r }), current: q.range === r }))} />
          </>
        }
        tabs={<StreamTabs label="Status" tabs={statusTabs.map((t) => ({ key: t.value || "all", text: t.text, href: issuesHref(project, q, { status: t.value }), current: t.value === q.status }))} />}
        tabActions={<StreamChoice label="Sort" options={ISSUE_SORTS.map((s) => ({ key: s, text: SORT_LABEL[s], href: issuesHref(project, q, { sort: s }), current: q.sort === s }))} />}
      />
      {list === null ? (
        <div className="st-body">
          <ErrorState text={ISSUES_LOAD_FAILED} href={issuesHref(project, q)} />
        </div>
      ) : list.issues.length === 0 ? (
        <p className="st-empty">
          {q.source === "performance"
            ? `No performance issues in the last ${ISSUE_RANGE_LABEL[q.range]}. N+1 queries, slow queries and repeated outbound calls found in stored traces show up here.`
            : `No issues in the last ${ISSUE_RANGE_LABEL[q.range]}. Exceptions your app raises and server-side error responses show up here, grouped into issues.`}
        </p>
      ) : (
        <div className="st-wrap">
          <table className="st-table is-stream">
            <caption className="is-sr">Issues</caption>
            <thead>
              <tr>
                <th scope="col">Issue</th>
                <th scope="col">Seen</th>
                <th scope="col">{ISSUE_RANGE_LABEL[q.range]}</th>
                <th scope="col" className="tbl-num">
                  Events
                </th>
                <th scope="col" className="tbl-num">
                  Consumers
                </th>
                <th scope="col">
                  <span className="is-sr">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.issues.map((i) => (
                <IssueRow key={i.id} project={project} q={q} issue={i} now={now} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function IssueRow({ project, q, issue: i, now }: { project: string; q: IssuesQuery; issue: IssueSummary; now: number }) {
  const { type, message } = splitTitle(i.title);
  const state = issueState(i, now);
  const byRelease = resolutionShort(i);
  const regressedIn = regressionText(i);
  const showCulprit = i.culprit && !i.title.startsWith(i.culprit.replace(/<n>/g, "")) && !i.culprit.startsWith(type);
  const showExample = i.example && i.example !== message && i.example !== type && !i.title.includes(i.example);
  return (
    <tr className="is-row">
      <th scope="row">
        <div className="is-item">
          <span className="is-item__title">
            <Link href={issueHref(project, i.id, q)}>{type}</Link>
            {message ? <em>{message}</em> : null}
          </span>
          <span className="is-item__meta">
            {state.label === "Ongoing" ? null : (
              <span className={`is-state ${state.tone}`} title={regressedIn ?? (i.regressed_at ? `Came back ${i.regressed_at}` : undefined)}>
                {state.label}
              </span>
            )}
            {byRelease ? <span title="How it was resolved">{byRelease}</span> : regressedIn ? <span>{regressedIn.replace(/^Regressed /, "")}</span> : null}
            {i.server_caused ? <span className="is-state st-chip--warn">{serverCausedLabel(i.server_caused)}</span> : null}
            {showCulprit ? <span className="st-loc">{i.culprit}</span> : null}
            <span>{i.app_name}</span>
            <span title={environmentsText(i.environments)}>{i.environments.length === 1 ? i.environments[0].name : `${i.environments.length} environments`}</span>
          </span>
          {showExample ? <span className="is-example">{i.example}</span> : null}
        </div>
      </th>
      <td className="is-seen">
        <span title={i.last_seen}>{formatAgo(i.last_seen, now)}</span>
        <span className="inl-sub" title={i.first_seen}>
          {formatAgo(i.first_seen, now).replace(/ ago$/, "")} old
        </span>
      </td>
      <td>
        <StreamSpark values={i.series} label={`Events over the last ${ISSUE_RANGE_LABEL[q.range]}`} />
      </td>
      <td className="tbl-num is-big">{formatCount(i.occurrences)}</td>
      <td className="tbl-num is-big">{i.affected_consumers > 0 ? formatCount(i.affected_consumers) : <span className="st-quiet">–</span>}</td>
      <td className="is-stream__actions">
        <IssueActions project={project} issue={i} />
      </td>
    </tr>
  );
}
