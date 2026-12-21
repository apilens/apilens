import Link from "next/link";
import { incidentHref } from "@/lib/alerts";
import { formatAgo, formatCount } from "@/lib/first-data";
import type { IssueDetail, NamedApp, PerformanceEvidence } from "@/lib/identity";
import { regressionText, releaseLink, resolutionText } from "@/lib/issue-releases";
import {
  ISSUE_LOAD_FAILED,
  ISSUE_RANGES,
  ISSUE_RANGE_LABEL,
  ISSUE_STATUS_LABEL,
  type IssuesQuery,
  PERFORMANCE_COUNT_NOTE,
  callsText,
  issueHistory,
  issueHref,
  issueKind,
  issuesHref,
  serverCausedLabel,
  traceSpanHref,
} from "@/lib/issues";
import { formatExact } from "@/lib/passkey-settings";
import { formatLatency } from "@/lib/traffic";
import { ExternalLinks } from "../external-links";
import { PageHeader } from "../page-header";
import { ErrorState } from "../states";
import { IssueActions } from "./issue-actions";
import { IssueEvents } from "./issue-events";
import { SuspectCard } from "./suspect-card";
import "../incidents/incidents.css";
import "./issues.css";
import "./issue-detail.css";

const DAY_MS = 24 * 60 * 60 * 1000;
const CHART_WIDTH = 720;
const CHART_HEIGHT = 120;

type IssueState = "new" | "ongoing" | "regressed" | "resolved" | "archived";
const STATE_TEXT: Record<IssueState, string> = { new: "New", ongoing: "Ongoing", regressed: "Regressed", resolved: "Resolved", archived: "Archived" };

/** Where the Issue stands, as one word: Resolved or Archived by its status, else Regressed when it came back, New in its first 7 days, then Ongoing. */
export function issueState(i: Pick<IssueDetail, "status" | "regressed" | "first_seen">, now: number): IssueState {
  if (i.status === "resolved") return "resolved";
  if (i.status === "ignored") return "archived";
  if (i.regressed) return "regressed";
  return now - Date.parse(i.first_seen) < 7 * DAY_MS ? "new" : "ongoing";
}

const clock = (iso: string, range: IssuesQuery["range"]) => {
  const d = new Date(iso);
  return range === "7d" || range === "30d" ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
};

/** Events per bucket as bars, with the busiest bucket's count as the scale and the range's ends under it. */
function EventsChart({ issue, range }: { issue: IssueDetail; range: IssuesQuery["range"] }) {
  const values = issue.series ?? [];
  const max = Math.max(1, ...values);
  const w = CHART_WIDTH / Math.max(1, values.length);
  const buckets = issue.buckets ?? [];
  return (
    <figure className="isd-chart">
      <figcaption className="inc-chart__head">
        <span className="inc-chart__title">Events in the last {ISSUE_RANGE_LABEL[range]}</span>
        <span className="inc-legend inc-legend--req">Events {formatCount(issue.occurrences)}</span>
      </figcaption>
      <div className="inc-chart__plot">
        <span className="inc-chart__y" aria-hidden="true">
          <span>{formatCount(max)}</span>
          <span>0</span>
        </span>
        <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} role="img" aria-label={`Events over the last ${ISSUE_RANGE_LABEL[range]}`} preserveAspectRatio="none">
          <line className="inc-chart__grid" x1={0} x2={CHART_WIDTH} y1={CHART_HEIGHT - 0.5} y2={CHART_HEIGHT - 0.5} />
          {values.map((v, i) => {
            const h = v === 0 ? 0 : Math.max(2, (v / max) * CHART_HEIGHT);
            return (
              <rect key={i} className="isd-chart__bar" x={i * w + w * 0.12} width={w * 0.76} y={CHART_HEIGHT - h} height={h}>
                <title>{`${buckets[i] ? new Date(buckets[i]).toISOString() : ""}: ${v}`}</title>
              </rect>
            );
          })}
        </svg>
      </div>
      {buckets.length > 0 ? (
        <div className="inc-chart__x" aria-hidden="true">
          <span>{clock(buckets[0], range)}</span>
          <span>{clock(buckets[buckets.length - 1], range)}</span>
        </div>
      ) : null}
    </figure>
  );
}

/**
 * A performance Issue's evidence: the latest stored traces the pattern was found in. Each row says
 * when, under which endpoint, how many calls took how long, and what was called; it opens the
 * trace with the offender span opened in its waterfall.
 */
function Evidence({ project, rows, http, now, tz }: { project: string; rows: PerformanceEvidence[]; http: boolean; now: number; tz: string }) {
  if (rows.length === 0) return <p className="inc-note">No traces with this pattern in this range.</p>;
  return (
    <div className="isd-evidence__wrap">
      <table className="isd-evidence">
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Endpoint</th>
            <th scope="col" className="isd-evidence__num">
              Calls
            </th>
            <th scope="col" className="isd-evidence__num">
              Total time
            </th>
            <th scope="col">{http ? "URL shape" : "Statement"}</th>
            <th scope="col">
              <span className="is-sr">Trace</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr key={`${e.trace_id}${e.span_id}`}>
              <td title={formatExact(e.timestamp, tz)}>{formatAgo(e.timestamp, now)}</td>
              <td>{e.root_path ? <code>{`${e.root_method} ${e.root_path}`.trim()}</code> : <span className="st-quiet">–</span>}</td>
              <td className="isd-evidence__num">{formatCount(e.calls)}</td>
              <td className="isd-evidence__num" title={e.calls > 1 ? `${callsText(e.calls)}, the slowest ${formatLatency(e.max_ms)}` : undefined}>
                {formatLatency(e.total_ms)}
              </td>
              <td className="isd-evidence__subject" title={e.dep_target ? `${e.dep_system} · ${e.dep_target}` : e.dep_system}>
                <code>{e.subject}</code>
              </td>
              <td>
                <Link className="inc-link" href={traceSpanHref(project, e.trace_id, e.span_id)} prefetch={false}>
                  Open trace
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A release version, linked to its page when it is still one of the app's releases. */
function ReleaseName({ project, issue, version }: { project: string; issue: IssueDetail; version: string | null | undefined }) {
  const r = releaseLink(project, issue, version);
  if (!r) return <span className="st-quiet">No release</span>;
  return r.href ? (
    <Link className="inc-link inc-mono" href={r.href} prefetch={false}>
      {r.version}
    </Link>
  ) : (
    <span className="inc-mono">{r.version}</span>
  );
}

/** Links that keep the page and change one part of its query (range or environment). */
function Picker({ label, current, options }: { label: string; current: string; options: { value: string; text: string; href: string }[] }) {
  return (
    <nav className="isd-picker" aria-label={label}>
      {options.map((o) => (
        <Link key={o.value} href={o.href} aria-current={o.value === current ? "true" : undefined}>
          {o.text}
        </Link>
      ))}
    </nav>
  );
}

/**
 * `/project/<project>/errors/<issue>`: one Issue laid out edge to edge. A header band says what it
 * is, where it is raised and where it stands, with its event and consumer totals; the action bar
 * under it holds Resolve and Archive and the range and environment. The main column has the events
 * chart and the events themselves, one at a time; the side column the first and last seen, the
 * environments, the Incidents it caused or contributed to, and links.
 */
export function IssueDetailView({ project, query: q, issue, apps = [], now, tz = "UTC", logs }: { project: string; query: IssuesQuery; issue: IssueDetail | null; apps?: NamedApp[]; now: number; tz?: string; logs: boolean }) {
  const back = issuesHref(project, q);
  if (issue === null) {
    return (
      <div className="page is">
        <PageHeader title="Issue" />
        <ErrorState text={ISSUE_LOAD_FAILED} href={back} />
      </div>
    );
  }
  const state = issueState(issue, now);
  const history = issueHistory(issue);
  const kind = issueKind(issue);
  const performance = issue.source === "performance";
  const resolved = resolutionText(issue);
  const regressed = regressionText(issue);
  return (
    <div className="page is isd">
      <header className="isd-head">
        <div className="isd-head__main">
          <p className="isd-head__ref">
            <Link className="inc-link" href={back}>
              Errors
            </Link>
            <span aria-hidden="true">/</span>
            <span className="inc-sev">{kind}</span>
            <span className={`isd-state isd-state--${state}`}>{STATE_TEXT[state]}</span>
            {issue.server_caused ? <span className="inc-sev inc-sev--medium">{serverCausedLabel(issue.server_caused)}</span> : null}
          </p>
          <h1 className="isd-head__title">{issue.title}</h1>
          <p className="isd-head__culprit">
            <span className="inc-mono">{issue.culprit}</span> · {issue.app_name}
          </p>
          {issue.example ? <p className="isd-head__example">{issue.example}</p> : null}
        </div>
        <dl className="inc-head__totals">
          <div>
            <dt>Events</dt>
            <dd>{formatCount(issue.occurrences)}</dd>
          </div>
          <div>
            <dt>Consumers</dt>
            <dd>{formatCount(issue.affected_consumers)}</dd>
          </div>
          {issue.first_release ? (
            <div>
              <dt>First seen in</dt>
              <dd>
                <ReleaseName project={project} issue={issue} version={issue.first_release} />
              </dd>
            </div>
          ) : null}
        </dl>
      </header>

      <section className="isd-bar" aria-label="Triage">
        <IssueActions project={project} issue={issue} releases={{ current_release: issue.current_release, release_ordering: issue.release_ordering }} />
        {history ? (
          <span className="inc-actor">
            {resolved ?? ISSUE_STATUS_LABEL[issue.status]} by {history.who} <span title={formatExact(history.at, tz)}>{formatAgo(history.at, now)}</span>
          </span>
        ) : resolved ? (
          <span className="inc-actor">{resolved}</span>
        ) : null}
        {regressed ? (
          <span className="inc-actor">
            {regressed}
            {issue.regressed_at ? (
              <>
                {" "}
                <span title={formatExact(issue.regressed_at, tz)}>{formatAgo(issue.regressed_at, now)}</span>
              </>
            ) : null}
          </span>
        ) : null}
        <span className="inc-bar__spacer" />
        <Picker
          label="Environment"
          current={q.env}
          options={[{ value: "", text: "All envs", href: issueHref(project, issue.id, { ...q, env: "" }) }, ...issue.environments.map((e) => ({ value: e.name, text: e.name, href: issueHref(project, issue.id, { ...q, env: e.name }) }))]}
        />
        <Picker label="Range" current={q.range} options={ISSUE_RANGES.map((r) => ({ value: r, text: r, href: issueHref(project, issue.id, { ...q, range: r }) }))} />
      </section>

      <div className="isd-layout">
        <div className="isd-main">
          {issue.suspect ? <SuspectCard project={project} issueId={issue.id} suspect={issue.suspect} stack={issue.samples[0]?.stack_trace} tz={tz} /> : null}
          <section className="isd-card" aria-label="Events over time">
            <EventsChart issue={issue} range={q.range} />
          </section>
          {performance ? (
            <section className="isd-section" aria-label="Traces with this pattern">
              <h2>Traces</h2>
              <p className="inc-note">{PERFORMANCE_COUNT_NOTE} A performance issue does not raise an alert.</p>
              <Evidence project={project} rows={issue.evidence ?? []} http={issue.detector === "repeated_http_call"} now={now} tz={tz} />
            </section>
          ) : issue.source === "response" ? (
            <section className="isd-section" aria-label="Events">
              <h2>Events</h2>
              <p className="inc-note">An error response issue groups responses by status and message; it keeps no stack trace. Open the endpoint or Explore to see the requests.</p>
            </section>
          ) : (
            <section className="isd-section" aria-label="Sample events">
              <h2>Events</h2>
              <IssueEvents project={project} samples={issue.samples} stack={issue.stack} apps={apps} now={now} tz={tz} logs={logs} />
            </section>
          )}
        </div>

        <aside className="isd-side" aria-label="Issue details">
          <section className="isd-side__block" aria-label="Seen">
            <dl className="isd-side__facts">
              <div>
                <dt>Last seen</dt>
                <dd title={formatExact(issue.last_seen, tz)}>{formatAgo(issue.last_seen, now)}</dd>
              </div>
              <div>
                <dt>First seen</dt>
                <dd title={formatExact(issue.first_seen, tz)}>{formatAgo(issue.first_seen, now)}</dd>
              </div>
              {issue.first_release !== undefined ? (
                <>
                  <div>
                    <dt>First seen in</dt>
                    <dd>
                      <ReleaseName project={project} issue={issue} version={issue.first_release} />
                    </dd>
                  </div>
                  <div>
                    <dt>Last seen in</dt>
                    <dd>
                      <ReleaseName project={project} issue={issue} version={issue.last_release} />
                    </dd>
                  </div>
                </>
              ) : null}
              <div>
                <dt>App</dt>
                <dd>{issue.app_name}</dd>
              </div>
            </dl>
          </section>

          <section className="isd-side__block" aria-label="Environments">
            <h2>Environments</h2>
            <table className="isd-envs">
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

          {(issue.incidents ?? []).length > 0 ? (
            <section className="isd-side__block" aria-label="Incidents">
              <h2>Incidents</h2>
              <ul className="isd-incidents">
                {(issue.incidents ?? []).map((i) => (
                  <li key={i.id}>
                    <Link className="inc-link" href={incidentHref(project, i.ref)}>
                      {i.reference} {i.title}
                    </Link>
                    <span className="inc-actor">
                      {i.role === "cause" ? "Cause" : "Related"} · {i.state} · <span title={formatExact(i.started_at, tz)}>{formatAgo(i.started_at, now)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <div className="isd-side__block">
            <ExternalLinks project={project} target={{ kind: "issue", id: issue.id }} links={issue.links} />
          </div>
        </aside>
      </div>
    </div>
  );
}
