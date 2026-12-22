import Link from "next/link";
import { incidentHref } from "@/lib/alerts";
import { formatAgo, formatCount } from "@/lib/first-data";
import type {
  QueryRange,
  ReleaseCommits,
  ReleaseDeploy,
  ReleaseDetail,
  ReleaseEndpoints,
  ReleaseIssues,
  ReleaseSeries,
} from "@/lib/identity";
import { DEFAULT_ISSUE_RANGE, issueHref } from "@/lib/issues";
import { projectSectionHref } from "@/lib/project-settings";
import {
  HEALTH_LABEL,
  ISSUE_KINDS,
  RANGE_TEXT,
  RELEASE_RANGES,
  RELEASE_TABPANEL_ID,
  RELEASE_TABS,
  type ReleaseQuery,
  STAGE_LABEL,
  type Tile,
  commitsLead,
  endpointRows,
  errorChange,
  faultySentence,
  formatWhen,
  markerAt,
  p95Change,
  releaseEnv,
  releaseHref,
  releaseMeta,
  releaseTabId,
  releaseTiles,
  releasesHref,
  sideP95,
  sideRate,
  tooFewToJudge,
  waitingNote,
  waitingTiles,
} from "@/lib/releases";
import { splitTitle } from "../issues/issue-stream";
import { ObIcon } from "../onboarding/ob";
import { ErrorState } from "../states";
import { CommitList } from "./commit-list";
import { ServerRateChart, ShareChart } from "./release-charts";
import { ReleaseTabs } from "./release-tabs";
import { RowLink } from "./row-link";
import { Adoption, ReleasesBar, StateWord, ToolbarMenu } from "./toolbar";
import "./releases.css";

export interface ReleaseData {
  detail: ReleaseDetail;
  /** The range read: the URL's, or the one "Since deploy" stands for. */
  range: QueryRange;
  appName: string;
  /** Each read below is null when the API could not answer it. */
  series: ReleaseSeries | null;
  endpoints: ReleaseEndpoints | null;
  /** Null as well while the issues read does not exist yet (Lane C): then the tab shows its empty state. */
  issues: ReleaseIssues | null;
  commits: ReleaseCommits | null;
  /** Full sha → how many Issues suspect the commit (Commits tab only; empty otherwise or when unknown). */
  suspects: Record<string, number>;
  deploys: ReleaseDeploy[] | null;
  /** Requests per environment over the same range (Overview's table); absent ones are unknown. */
  envRequests: Record<string, number>;
  /** The incident the bad-release check opened, when it can be named. */
  incident: { ref: number; reference: string; started_at: string } | null;
}

/**
 * `/project/<project>/releases/<id>` (Figma RL2–RL6, RL10): the release's title with its health and
 * stage in the environment, what it is (app, environment, commit, deploy, commits, previous
 * release), a banner when the bad-release check called it faulty, five tiles against the previous
 * release (or how far it is from being judged), then its tabs.
 */
export function ReleaseView({ project, query: q, data: d, tz, now }: { project: string; query: ReleaseQuery; data: ReleaseData; tz: string; now: number }) {
  const r = d.detail.release;
  const env = releaseEnv(r, d.detail.environment || q.env);
  const envName = env?.name ?? d.detail.environment;
  const prev = d.detail.previous;
  const pv = prev?.version ?? "";
  const keep = { env: q.env, range: q.range };
  const authors = d.commits ? new Set((d.commits.commits ?? []).map((c) => (c.author_email || c.author_name).toLowerCase())).size : 0;
  const waiting = tooFewToJudge(env, d.detail.current?.metrics ?? null);
  const tiles: Tile[] = waiting ? waitingTiles(d.detail.current?.metrics ?? null, env, pv) : releaseTiles(d.detail);
  const faulty = env?.health === "faulty" && env.incident_id;
  const endpointsCount = d.endpoints ? (d.endpoints.endpoints ?? []).length : null;

  const tabs = RELEASE_TABS.map((t) => ({
    id: t.id,
    label: t.label,
    href: releaseHref(project, r.id, { ...keep, tab: t.id }),
    count:
      t.id === "endpoints" ? endpointsCount : t.id === "issues" ? (d.issues?.counts.new ?? null) : t.id === "commits" ? (d.commits?.total ?? null) : t.id === "deploys" ? (d.deploys?.length ?? null) : null,
  }));

  return (
    <div className="page rel">
      <ReleasesBar crumbs={[{ text: "Releases", href: releasesHref(project, envName ? { env: envName } : {}) }, { text: r.version }]}>
        <ToolbarMenu
          icon="box"
          label="Environment"
          text={[d.appName || "Every app", envName || "No environment"].join(" · ")}
          groups={[
            {
              label: "Environment",
              options: (r.environments ?? []).map((e) => ({ key: e.name, text: e.name, href: releaseHref(project, r.id, { ...q, env: e.name }), current: e.name === envName })),
            },
          ]}
        />
        <ToolbarMenu
          icon="clock"
          label="Time range"
          text={q.range ? RANGE_TEXT[q.range] : "Since deploy"}
          groups={[
            {
              options: [
                { key: "since", text: "Since deploy", href: releaseHref(project, r.id, { ...q, range: null }), current: q.range === null },
                ...RELEASE_RANGES.map((x) => ({ key: x, text: RANGE_TEXT[x], href: releaseHref(project, r.id, { ...q, range: x }), current: q.range === x })),
              ],
            },
          ]}
        />
      </ReleasesBar>
      <div className="rel-body">
        <header className="rel-title">
          <div className="rel-title__row">
            <h2>{r.version}</h2>
            {env ? <StateWord kind={env.health} text={HEALTH_LABEL[env.health]} /> : null}
            {env ? <StateWord kind={env.stage} text={STAGE_LABEL[env.stage]} /> : null}
          </div>
          <p className="rel-title__meta">
            {releaseMeta(r, { appName: d.appName, env, tz, authors, previousVersion: pv }).join(" · ")}
            {r.url ? (
              <>
                {" · "}
                <a href={r.url} target="_blank" rel="noreferrer">
                  {r.url.replace(/^https?:\/\//, "").slice(0, 60)}
                </a>
              </>
            ) : null}
          </p>
        </header>

        {faulty ? (
          <div className="rel-banner" role="status">
            <ObIcon name="info" />
            <p>{faultySentence(d.detail, d.incident ? { reference: d.incident.reference, at: formatWhen(d.incident.started_at, tz).split(", ")[1] ?? "" } : null)}</p>
            {d.incident ? (
              <Link className="ah-btn ah-btn--secondary" href={incidentHref(project, d.incident.ref)}>
                Open incident
              </Link>
            ) : null}
          </div>
        ) : null}

        {tiles.length ? (
          <dl className="rel-stats" style={{ ["--rel-cols" as string]: tiles.length }}>
            {tiles.map((t) => (
              <div key={t.label} className="rel-stat">
                <dt>{t.label}</dt>
                <dd>
                  <span className="rel-stat__value">{t.value}</span>
                  <span className={`rel-stat__sub${t.tone === "worse" ? " rel-worse" : ""}`} title={t.sub}>
                    {t.sub}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {waiting && d.detail.current ? <p className="rel-note">{waitingNote(pv)}</p> : null}

        <ReleaseTabs tabs={tabs} current={q.tab} />
        <div id={RELEASE_TABPANEL_ID} role="tabpanel" aria-labelledby={releaseTabId(q.tab)} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {q.tab === "overview" ? <Overview project={project} q={q} d={d} envName={envName} tz={tz} /> : null}
          {q.tab === "endpoints" ? <Endpoints project={project} q={q} d={d} pv={pv} /> : null}
          {q.tab === "issues" ? <Issues project={project} q={q} d={d} envName={envName} now={now} /> : null}
          {q.tab === "commits" ? <Commits project={project} q={q} d={d} pv={pv} /> : null}
          {q.tab === "deploys" ? <Deploys d={d} tz={tz} /> : null}
        </div>
      </div>
    </div>
  );
}

function Overview({ project, q, d, envName, tz }: { project: string; q: ReleaseQuery; d: ReleaseData; envName: string; tz: string }) {
  const r = d.detail.release;
  const env = releaseEnv(r, envName);
  const points = d.series?.points ?? [];
  const prev = d.detail.previous;
  const releasedAt = env ? markerAt(env) : r.first_seen;
  return (
    <>
      {d.series === null ? (
        <ErrorState text="Couldn’t load the charts just now." href={releaseHref(project, r.id, q)} />
      ) : points.length ? (
        <>
          <ServerRateChart
            points={points}
            releasedAt={releasedAt}
            version={r.version}
            previous={prev && prev.metrics.requests > 0 ? { version: prev.version, rate: prev.metrics.server_error_rate } : null}
          />
          <ShareChart points={points} releasedAt={releasedAt} version={r.version} previousVersion={prev?.version ?? ""} />
        </>
      ) : null}
      <div className="rel-section-head">
        <h3>Environments</h3>
        <p>stage and health per environment</p>
      </div>
      <div className="rel-table-wrap">
        <table className="rel-table" aria-label="Environments">
          <thead>
            <tr>
              <th scope="col">Environment</th>
              <th scope="col" style={{ width: 140 }}>
                Stage
              </th>
              <th scope="col" style={{ width: 140 }}>
                Adoption
              </th>
              <th scope="col" style={{ width: 160 }}>
                Health
              </th>
              <th scope="col" className="tbl-num" style={{ width: 100 }}>
                Requests
              </th>
              <th scope="col" style={{ width: 160 }}>
                First deploy
              </th>
            </tr>
          </thead>
          <tbody>
            {(r.environments ?? []).map((e) => {
              const href = releaseHref(project, r.id, { ...q, env: e.name });
              const n = d.envRequests[e.name];
              return (
                <RowLink key={e.name} href={href} current={e.name === envName}>
                  <th scope="row" className="rel-mono">
                    <Link className="rel-cell-link" href={href} scroll={false}>
                      {e.name}
                    </Link>
                  </th>
                  <td>
                    <StateWord kind={e.stage} text={STAGE_LABEL[e.stage]} />
                  </td>
                  <td>
                    <Adoption share={e.adoption} />
                  </td>
                  <td>
                    <StateWord kind={e.health} text={HEALTH_LABEL[e.health]} />
                  </td>
                  <td className="tbl-num rel-mono">{n === undefined ? "–" : formatCount(n)}</td>
                  <td className="rel-mono rel-soft">
                    {e.first_deploy_at ? formatWhen(e.first_deploy_at, tz) : "–"}
                  </td>
                </RowLink>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Endpoints({ project, q, d, pv }: { project: string; q: ReleaseQuery; d: ReleaseData; pv: string }) {
  const r = d.detail.release;
  if (d.endpoints === null) return <ErrorState text="Couldn’t load the endpoints just now." href={releaseHref(project, r.id, q)} />;
  const all = d.endpoints.endpoints ?? [];
  if (all.length === 0) return <p className="rel-inline-empty">No endpoint served by this release{pv ? ` or by ${pv}` : ""} in this range yet.</p>;
  const { rows, folded } = endpointRows(all, q.all);
  return (
    <>
      <p className="rel-note">{pv ? `Compared with ${pv} over the same length of each release's traffic. Worst first.` : "No earlier release to compare with: every endpoint is new."}</p>
      <div className="rel-table-wrap">
        <table className="rel-table" aria-label="Endpoints compared with the previous release">
          <thead>
            <tr>
              <th scope="col">Endpoint</th>
              <th scope="col" className="tbl-num" style={{ width: 110 }}>
                Requests
              </th>
              <th scope="col" className="tbl-num" style={{ width: 200 }}>
                Error rate, before → after
              </th>
              <th scope="col" className="tbl-num" style={{ width: 100 }}>
                Change
              </th>
              <th scope="col" className="tbl-num" style={{ width: 180 }}>
                p95, before → after
              </th>
              <th scope="col" className="tbl-num" style={{ width: 100 }}>
                Change
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => {
              const ec = errorChange(e);
              const lc = p95Change(e);
              return (
                <tr key={`${e.method} ${e.path}`}>
                  <th scope="row" className="rel-mono">
                    <span style={{ display: "inline-block", width: 48 }}>{e.method}</span>
                    {e.path}
                  </th>
                  <td className="tbl-num rel-mono">{formatCount(e.change === "gone" ? e.before.requests : e.after.requests)}</td>
                  <td className="tbl-num rel-mono">
                    {sideRate(e.before)} → {sideRate(e.after)}
                  </td>
                  <td className={`tbl-num rel-mono${ec.worse ? " rel-worse" : " rel-soft"}`}>{ec.text}</td>
                  <td className="tbl-num rel-mono">
                    {sideP95(e.before)} → {sideP95(e.after)}
                  </td>
                  <td className={`tbl-num rel-mono${lc.worse ? " rel-worse" : " rel-soft"}`}>{lc.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="rel-note">
        Showing {formatCount(rows.length)} of {formatCount(all.length)} endpoints
        {folded > 0 ? (
          <>
            {" · "}
            <Link href={releaseHref(project, r.id, { ...q, tab: "endpoints", all: true })} scroll={false}>
              {formatCount(folded)} more with no change
            </Link>
          </>
        ) : null}
      </p>
    </>
  );
}

function Issues({ project, q, d, envName, now }: { project: string; q: ReleaseQuery; d: ReleaseData; envName: string; now: number }) {
  const r = d.detail.release;
  const list = d.issues;
  const issues = list?.issues ?? [];
  const consumers = issues.some((i) => typeof i.consumers === "number");
  return (
    <>
      <nav className="rel-kinds" aria-label="Issues of this release">
        {ISSUE_KINDS.map((k) => (
          <Link key={k.id} href={releaseHref(project, r.id, { ...q, tab: "issues", kind: k.id })} aria-current={k.id === q.kind ? "true" : undefined} scroll={false}>
            {k.label}
            <span>{list ? formatCount(list.counts[k.id] ?? 0) : "–"}</span>
          </Link>
        ))}
      </nav>
      {issues.length === 0 ? (
        <p className="rel-inline-empty">
          {q.kind === "new"
            ? `No issue started in ${r.version}.`
            : q.kind === "regressed"
              ? `No resolved issue came back in ${r.version}.`
              : q.kind === "resolved"
                ? `No issue was marked resolved in ${r.version}.`
                : `No issue was seen in ${r.version}.`}
        </p>
      ) : (
        <div className="rel-table-wrap">
          <table className="rel-table" aria-label="Issues">
            <thead>
              <tr>
                <th scope="col">Issue</th>
                <th scope="col" style={{ width: 280 }}>
                  Where
                </th>
                <th scope="col" className="tbl-num" style={{ width: 72 }}>
                  Events
                </th>
                {consumers ? (
                  <th scope="col" className="tbl-num" style={{ width: 88 }}>
                    Consumers
                  </th>
                ) : null}
                <th scope="col" style={{ width: 100 }}>
                  First seen
                </th>
                <th scope="col" className="tbl-num" style={{ width: 96 }}>
                  Last seen
                </th>
              </tr>
            </thead>
            <tbody>
              {issues.map((i) => {
                const { type, message } = splitTitle(i.title);
                const href = issueHref(project, i.id, { range: DEFAULT_ISSUE_RANGE, env: envName });
                return (
                  <RowLink key={i.id} href={href}>
                    <th scope="row">
                      <Link className="rel-cell-link rel-issue" href={href}>
                        <b>{type}</b>
                        {message ? <em>{message}</em> : null}
                      </Link>
                    </th>
                    <td className="rel-mono rel-soft">
                      <span className="rel-trunc" style={{ maxWidth: 270 }} title={i.culprit}>
                        {i.culprit}
                      </span>
                    </td>
                    <td className="tbl-num rel-mono">{formatCount(i.occurrences)}</td>
                    {consumers ? <td className="tbl-num rel-mono">{typeof i.consumers === "number" ? formatCount(i.consumers) : "–"}</td> : null}
                    <td className="rel-mono">
                      {i.first_release && i.release_ids?.[i.first_release] ? (
                        <Link href={releaseHref(project, i.release_ids[i.first_release], { env: q.env })}>{i.first_release}</Link>
                      ) : (
                        (i.first_release ?? "–")
                      )}
                    </td>
                    <td className="tbl-num rel-mono rel-soft">
                      <span title={i.last_seen}>{formatAgo(i.last_seen, now).replace(/^(\d+)([smhd]) ago$/, (_, n, u) => `${n} ${{ s: "s", m: "min", h: "h", d: "d" }[u as "s"]} ago`)}</span>
                    </td>
                  </RowLink>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="rel-note">
        New: first seen in {r.version}. Regressed: resolved earlier, seen again in {r.version}. Resolved in this release: marked “in {r.version}” or “in next release”.
      </p>
    </>
  );
}

function Commits({ project, q, d, pv }: { project: string; q: ReleaseQuery; d: ReleaseData; pv: string }) {
  const r = d.detail.release;
  if (d.commits === null) return <ErrorState text="Couldn’t load the commits just now." href={releaseHref(project, r.id, q)} />;
  const commits = d.commits.commits ?? [];
  if (commits.length === 0) {
    return (
      <p className="rel-inline-empty">
        No commits were sent for {r.version}. Add the release step to CI to send them with their files:{" "}
        <Link href={projectSectionHref(project, { slug: "releases" })}>Project settings › Releases</Link>.
      </p>
    );
  }
  return (
    <>
      <p className="rel-note">{commitsLead(d.commits.total, r, pv)}</p>
      <CommitList commits={commits} suspects={d.suspects} />
      {d.commits.next_cursor ? (
        <p className="rel-note">
          <Link href={releaseHref(project, r.id, { ...q, tab: "commits", cursor: d.commits.next_cursor })} scroll={false}>
            Older commits
          </Link>
        </p>
      ) : null}
    </>
  );
}

function Deploys({ d, tz }: { d: ReleaseData; tz: string }) {
  const deploys = d.deploys;
  return (
    <>
      {deploys === null ? (
        <p className="rel-inline-empty">Couldn’t load the deploys just now.</p>
      ) : deploys.length === 0 ? (
        <p className="rel-inline-empty">No deploy of {d.detail.release.version} was reported.</p>
      ) : (
        <div className="rel-table-wrap">
          <table className="rel-table" aria-label="Deploys">
            <thead>
              <tr>
                <th scope="col" style={{ width: 176 }}>
                  Environment
                </th>
                <th scope="col" style={{ width: 176 }}>
                  When
                </th>
                <th scope="col">URL</th>
                <th scope="col" style={{ width: 176 }}>
                  Commit
                </th>
              </tr>
            </thead>
            <tbody>
              {deploys.map((x) => (
                <tr key={x.id}>
                  <th scope="row" className="rel-mono">
                    {x.environment || "–"}
                  </th>
                  <td className="rel-mono">{formatWhen(x.deployed_at, tz)}</td>
                  <td className="rel-mono rel-soft">
                    {x.url ? (
                      <a className="rel-trunc" style={{ color: "inherit", maxWidth: 640 }} href={x.url} target="_blank" rel="noreferrer">
                        {x.url.replace(/^https?:\/\//, "")}
                      </a>
                    ) : (
                      "–"
                    )}
                  </td>
                  <td className="rel-mono rel-soft">{x.commit ? x.commit.slice(0, 7) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="rel-note">Deploys come from the release action or POST /v1/deploys. Without one, APILens uses the first request that names the release.</p>
    </>
  );
}
