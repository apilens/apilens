import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { type ReleaseData, ReleaseView } from "@/components/releases/release-detail";
import { getContext } from "@/lib/auth/server";
import { type ReleaseDetail, identity } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { parseReleaseQuery, releaseEnv, releaseHref, releasesHref, sinceDeployRange } from "@/lib/releases";
import { findProject } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { resolveTimeZone } from "@/lib/time-zone";

type Params = { project: string; releaseId: string };
const ok = <T,>(v: T | null | 404): T | null => (v === 404 ? null : v);

export const metadata: Metadata = { title: "Releases" };

// One release (ADR 0026, Figma RL2–RL6): its health in an environment against the release before
// it, then the tab in `?tab=` (overview, endpoints, issues, commits, deploys). Without `?range=`
// the reads cover "Since deploy": the smallest range that reaches back to its first deploy there.
export default async function ReleasePage({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<SearchParams> }) {
  const { project, releaseId } = await params;
  const q = parseReleaseQuery(await searchParams);
  const next = releaseHref(project, releaseId, q);
  const context = await getContext(next);
  if (!findProject(context, project)) notFound();
  const now = Date.now();

  const first = await read(next, (o) => identity().getRelease(project, releaseId, { environment: q.env, range: q.range ?? "24h" }, o));
  if (first === 404) notFound();
  let detail: ReleaseDetail | null = first;
  const env = detail ? releaseEnv(detail.release, detail.environment || q.env) : undefined;
  const range = q.range ?? sinceDeployRange(env, now);
  if (detail && range !== (q.range ?? "24h")) detail = ok(await read(next, (o) => identity().getRelease(project, releaseId, { environment: q.env, range }, o))) ?? detail;

  if (!detail) {
    return (
      <AppShell context={context} project={project} view="releases">
        <div className="page">
          <p>
            Couldn’t load this release just now. <a href={next}>Try again</a> or go back to <a href={releasesHref(project)}>Releases</a>.
          </p>
        </div>
      </AppShell>
    );
  }
  const d = detail;
  const envName = d.environment;
  const scope = { environment: envName, range };
  const [apps, series, endpoints, issues, commits, deploys] = await Promise.all([
    read(next, (o) => identity().projectApps(project, o)),
    q.tab === "overview" ? read(next, (o) => identity().releaseSeries(project, releaseId, scope, o)) : Promise.resolve(null),
    read(next, (o) => identity().releaseEndpoints(project, releaseId, scope, o)),
    // The issues read may not exist on this server yet: a 404 shows the tab's empty state.
    read(next, (o) => identity().releaseIssues(project, releaseId, { environment: envName, kind: q.kind }, o)),
    read(next, (o) => identity().releaseCommits(project, releaseId, { cursor: q.cursor }, o)),
    read(next, (o) => identity().releaseDeploys(project, releaseId, o)),
  ]);

  // Overview's environments table: requests per environment over the same range.
  const envRequests: Record<string, number> = {};
  if (q.tab === "overview") {
    await Promise.all(
      (d.release.environments ?? []).map(async (e) => {
        const got = e.name === envName ? d : ok(await read(next, (o) => identity().getRelease(project, releaseId, { environment: e.name, range }, o)));
        if (got?.current) envRequests[e.name] = got.current.metrics.requests;
      }),
    );
  }

  // The faulty banner names the incident the bad-release check opened.
  let incident: ReleaseData["incident"] = null;
  const at = releaseEnv(d.release, envName);
  if (at?.health === "faulty" && at.incident_id) {
    const list = ok(await read(next, (o) => identity().listIncidents(project, { environment: envName, limit: 100 }, o)));
    const found = (list?.incidents ?? []).find((i) => i.id === at.incident_id);
    if (found) incident = { ref: found.ref, reference: found.reference, started_at: found.started_at };
  }

  const data: ReleaseData = {
    detail: d,
    range,
    appName: ok(apps)?.apps?.find((a) => a.id === d.release.app_id)?.name ?? "",
    series: ok(series),
    endpoints: ok(endpoints),
    issues: ok(issues),
    commits: ok(commits),
    deploys: ok(deploys) === null ? null : (ok(deploys)?.deploys ?? []),
    envRequests,
    incident,
  };
  return (
    <AppShell context={context} project={project} view="releases">
      <ReleaseView project={project} query={q} data={data} tz={resolveTimeZone(context.user.preferences)} now={now} />
    </AppShell>
  );
}
