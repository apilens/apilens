import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { NamedApp, ReleaseListItem, ReleaseOrdering, TrafficPoint } from "@/lib/identity";
import { projectSectionHref } from "@/lib/project-settings";
import {
  HEALTH_LABEL,
  RANGE_TEXT,
  RELEASE_RANGES,
  type ReleasesQuery,
  STAGE_LABEL,
  formatWhen,
  listStats,
  pct,
  rangeWords,
  releaseEnv,
  releaseHref,
  releaseMarkers,
  releasesHref,
  scopeWords,
  shortSha,
} from "@/lib/releases";
import { formatLatency } from "@/lib/traffic";
import { ErrorState } from "../states";
import "../traffic/traffic.css";
import { RequestsStrip } from "./release-charts";
import { RowLink } from "./row-link";
import { Adoption, type MenuGroup, ReleasesBar, StateWord, ToolbarMenu } from "./toolbar";
import "./releases.css";

/** What each row reads beyond the list: its metrics over its own traffic and its deploys. */
export interface RowExtra {
  error_free_rate: number;
  p95_ms: number;
  new_issues: number;
  requests: number;
  /** Null when the deploys could not be read. */
  deploys: number | null;
}

export const RELEASES_LOAD_FAILED = "Couldn’t load the releases just now.";

/** The scope menu of the band: the app, then the environment. */
export function scopeGroups(project: string, q: ReleasesQuery, apps: readonly NamedApp[] | null, environments: readonly string[]): MenuGroup[] {
  const groups: MenuGroup[] = [];
  if (apps && apps.length > 1) {
    groups.push({
      label: "App",
      options: [{ key: "", text: "Every app", href: releasesHref(project, q, { app: "" }), current: !q.app }, ...apps.map((a) => ({ key: a.id, text: a.name, href: releasesHref(project, q, { app: a.id }), current: q.app === a.id }))],
    });
  }
  groups.push({
    label: "Environment",
    options: [
      { key: "", text: "Every environment", href: releasesHref(project, q, { env: "" }), current: !q.env },
      ...environments.map((e) => ({ key: e, text: e, href: releasesHref(project, q, { env: e }), current: q.env === e })),
    ],
  });
  return groups;
}

/** The scope button's words: "checkout-api · production". */
export function scopeText(appName: string, env: string): string {
  return [appName || "Every app", env || "Every environment"].join(" · ");
}

/**
 * `/project/<project>/releases` (Figma RL1): the releases of an app in an environment, newest (or
 * highest, under semver ordering) first. Three tiles (releases in range, the adopted one, faulty
 * ones), the requests of the range with a flag where each release first served traffic, then one
 * 32px row per release: stage, health, adoption, error-free rate, p95, new issues, first seen and
 * deploys. A whole row opens the release.
 */
export function ReleasesView({
  project,
  query: q,
  apps,
  environments,
  releases,
  nextCursor,
  extras,
  points,
  incidents,
  ordering,
  now,
  tz,
}: {
  project: string;
  query: ReleasesQuery;
  apps: NamedApp[] | null;
  environments: readonly string[];
  /** Null when the API could not answer. */
  releases: ReleaseListItem[] | null;
  nextCursor: string;
  extras: Record<string, RowExtra>;
  points: TrafficPoint[] | null;
  /** Incident id → its reference (INC-42), for the Faulty tile. */
  incidents: Record<string, string>;
  ordering: ReleaseOrdering;
  now: number;
  tz: string;
}) {
  const appName = apps?.find((a) => a.id === q.app)?.name ?? "";
  const onlyApp = apps?.length === 1 ? apps[0].name : "";
  const scopeApp = appName || onlyApp;
  const showApp = !q.app && (apps?.length ?? 0) > 1;
  const nameOf = (id: string | null) => apps?.find((a) => a.id === id)?.name ?? "";
  const bar = (
    <ReleasesBar crumbs={[{ text: "Releases" }]}>
      <ToolbarMenu icon="box" label="Scope" text={scopeText(scopeApp, q.env)} groups={scopeGroups(project, q, apps, environments)} />
      <ToolbarMenu
        icon="clock"
        label="Time range"
        text={RANGE_TEXT[q.range]}
        groups={[{ options: RELEASE_RANGES.map((r) => ({ key: r, text: RANGE_TEXT[r], href: releasesHref(project, q, { range: r }), current: r === q.range })) }]}
      />
    </ReleasesBar>
  );

  if (releases === null) {
    return (
      <div className="page rel">
        {bar}
        <div className="rel-body">
          <ErrorState text={RELEASES_LOAD_FAILED} href={releasesHref(project, q)} />
        </div>
      </div>
    );
  }
  if (releases.length === 0 && !q.cursor) {
    return (
      <div className="page rel">
        {bar}
        <div className="rel-body">
          <NoReleases project={project} appName={scopeApp} env={q.env} />
        </div>
      </div>
    );
  }

  const stats = listStats(releases, q.env, q.range, now);
  const first = stats.faulty[0];
  const firstRef = first?.incidentId ? incidents[first.incidentId] : undefined;
  const span = points?.length ? { from: Date.parse(points[0].ts), to: Date.parse(points[points.length - 1].ts) + stepOf(points) } : null;
  const markers = span ? releaseMarkers(releases, q.env, span.from, span.to) : [];
  const scopeLine = `${rangeWords(q.range)}${q.env ? ` · ${q.env}` : ""}`;

  return (
    <div className="page rel">
      {bar}
      <div className="rel-body">
        <dl className="rel-stats">
          <div className="rel-stat">
            <dt>Releases in range</dt>
            <dd>
              <span className="rel-stat__value">{formatCount(stats.inRange)}</span>
              <span className="rel-stat__sub">{scopeLine}</span>
            </dd>
          </div>
          <div className="rel-stat">
            <dt>Adopted now</dt>
            <dd>
              <span className="rel-stat__value">{stats.adopted ? stats.adopted.version : "—"}</span>
              <span className="rel-stat__sub">{stats.adopted ? `serves ${Math.round(stats.adopted.adoption * 100)}% of requests` : "no release serves most requests yet"}</span>
            </dd>
          </div>
          <div className="rel-stat">
            <dt>Faulty</dt>
            <dd>
              <span className="rel-stat__value">{formatCount(stats.faulty.length)}</span>
              {first ? (
                <span className="rel-stat__sub rel-worse">
                  {first.version}
                  {firstRef ? ` · incident ${firstRef} open` : ""}
                  {stats.faulty.length > 1 ? ` and ${stats.faulty.length - 1} more` : ""}
                </span>
              ) : (
                <span className="rel-stat__sub">none</span>
              )}
            </dd>
          </div>
        </dl>

        {points && points.length > 0 ? <RequestsStrip points={points} markers={markers.map((m) => ({ ...m, href: releaseHref(project, m.id, { env: q.env }) }))} rangeText={rangeWords(q.range)} /> : null}

        <div className="rel-table-wrap">
          <table className="rel-table" aria-label="Releases">
            <thead>
              <tr>
                <th scope="col">Release</th>
                <th scope="col" style={{ width: 112 }}>
                  Stage
                </th>
                <th scope="col" style={{ width: 96 }}>
                  Health
                </th>
                <th scope="col" style={{ width: 116 }}>
                  Adoption
                </th>
                <th scope="col" className="rel-num" style={{ width: 84 }}>
                  Error-free
                </th>
                <th scope="col" className="rel-num" style={{ width: 72 }}>
                  p95
                </th>
                <th scope="col" className="rel-num" style={{ width: 84 }}>
                  New issues
                </th>
                <th scope="col" style={{ width: 128 }}>
                  First seen
                </th>
                <th scope="col" className="rel-num" style={{ width: 64 }}>
                  Deploys
                </th>
              </tr>
            </thead>
            <tbody>
              {releases.map((r) => {
                const e = releaseEnv(r, q.env);
                const x = extras[r.id];
                const faulty = e?.health === "faulty";
                const href = releaseHref(project, r.id, { env: q.env || e?.name });
                const served = (x?.requests ?? r.metrics.requests) > 0;
                return (
                  <RowLink key={r.id} href={href}>
                    <th scope="row">
                      <Link className="rel-cell-link rel-version" href={href}>
                        <span>{r.version}</span>
                        {r.commit && r.commit !== r.version ? <span className="rel-version__sha">{shortSha(r.commit)}</span> : null}
                        {showApp && r.app_id ? <span className="rel-version__app">{nameOf(r.app_id)}</span> : null}
                      </Link>
                    </th>
                    <td>{e ? <StateWord kind={e.stage} text={STAGE_LABEL[e.stage]} /> : null}</td>
                    <td>{e ? <StateWord kind={e.health} text={HEALTH_LABEL[e.health]} /> : null}</td>
                    <td>{e ? <Adoption share={e.adoption} /> : null}</td>
                    <td className={`rel-num rel-mono${faulty ? " rel-worse" : ""}`}>{served ? pct(x?.error_free_rate ?? r.metrics.error_free_rate) : "–"}</td>
                    <td className={`rel-num rel-mono${faulty ? " rel-worse" : ""}`}>{x && x.requests > 0 ? formatLatency(x.p95_ms) : "–"}</td>
                    <td className="rel-num rel-mono">{x ? formatCount(x.new_issues) : "–"}</td>
                    <td className="rel-mono rel-soft">{formatWhen(e?.first_seen ?? r.first_seen, tz)}</td>
                    <td className="rel-num rel-mono">{x?.deploys === null || x?.deploys === undefined ? "–" : formatCount(x.deploys)}</td>
                  </RowLink>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="rel-note">
          {formatCount(releases.length)} {releases.length === 1 ? "release" : "releases"} of {scopeWords(scopeApp, q.env)}
          {nextCursor ? " on this page" : ""}. Ordered by {ordering === "semver" ? "version" : "time"}; change it in{" "}
          <Link href={projectSectionHref(project, { slug: "releases" })}>Project settings › Releases</Link>.
          {nextCursor ? (
            <>
              {" "}
              <Link href={releasesHref(project, q, { cursor: nextCursor })}>Older releases</Link>
            </>
          ) : null}
          {q.cursor ? (
            <>
              {" "}
              <Link href={releasesHref(project, { ...q, cursor: "" })}>Newest releases</Link>
            </>
          ) : null}
        </p>
      </div>
    </div>
  );
}

const stepOf = (points: readonly { ts: string }[]) => (points.length > 1 ? Date.parse(points[1].ts) - Date.parse(points[0].ts) : 3_600_000);

/** RL10 "No releases yet": where a release comes from, and the one setting that makes one. */
export function NoReleases({ project, appName, env }: { project: string; appName: string; env: string }) {
  return (
    <section className="rel-empty" aria-labelledby="rel-empty-title">
      <h2 id="rel-empty-title">No releases yet</h2>
      <p>
        A release appears the first time a request, log or heartbeat from {appName || "your apps"}
        {env ? ` in ${env}` : ""} names one. Set it once where the app runs:
      </p>
      <pre>
        <span className="rel-cm"># the version you deploy; every SDK reads it</span>
        {"\n"}APILENS_RELEASE=2.41.1
      </pre>
      <p className="rel-note">In CI the SDK also reads common variables such as GITHUB_SHA, so this is often already done.</p>
      <Link className="ah-btn ah-btn--secondary ex-tbtn" href={`${projectSectionHref(project, { slug: "sdk" })}#release`}>
        Open SDK setup
      </Link>
    </section>
  );
}
