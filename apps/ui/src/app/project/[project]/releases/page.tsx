import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ReleasesView } from "@/components/releases/releases-list";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { RELEASES_PAGE, defaultReleaseEnv, parseReleasesQuery, releaseEnv, releasesHref } from "@/lib/releases";
import { findProject } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { resolveTimeZone } from "@/lib/time-zone";

export const metadata: Metadata = { title: "Releases" };

const ok = <T,>(v: T | null | 404): T | null => (v === 404 ? null : v);

// Releases (ADR 0026, Figma RL1): every version the project's apps report, newest first, with its
// stage, health and adoption in the environment, over the range in the URL. The list read gives
// every number a row shows (rates, p95, new issues, deploys), so a page costs one read.
export default async function ReleasesPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const raw = await searchParams;
  const next = releasesHref(project);
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  const environments = found.project.environments ?? [];
  const q = parseReleasesQuery(raw, defaultReleaseEnv(environments));

  const [detail, apps] = await Promise.all([read(next, (o) => identity().getProject(project, o)), read(next, (o) => identity().projectApps(project, o))]);
  const ordering = ok(detail)?.release_ordering ?? "time";
  const [list, series] = await Promise.all([
    read(next, (o) =>
      identity().listReleases(project, { app: q.app, environment: q.env, range: q.range, cursor: q.cursor, limit: RELEASES_PAGE, sort: ordering === "semver" ? "version" : "first_seen" }, o),
    ),
    read(next, (o) => identity().trafficTimeseries(project, { range: q.range, env: q.env, ...(q.app ? { app: q.app } : {}) }, o)),
  ]);
  const releases = ok(list)?.releases ?? (list === null ? null : []);

  // The Faulty tile names the incident the bad-release check opened.
  const incidents: Record<string, string> = {};
  if ((releases ?? []).some((r) => releaseEnv(r, q.env)?.incident_id)) {
    const open = ok(await read(next, (o) => identity().listIncidents(project, { ...(q.env ? { environment: q.env } : {}), limit: 100 }, o)));
    for (const i of open?.incidents ?? []) incidents[i.id] = i.reference;
  }

  return (
    <ReleasesView
        project={project}
        query={q}
        apps={ok(apps)?.apps ?? null}
        environments={environments}
        releases={releases}
        nextCursor={ok(list)?.next_cursor ?? ""}
        points={ok(series)?.points ?? null}
        incidents={incidents}
        ordering={ordering}
        now={Date.now()}
        tz={resolveTimeZone(context.user.preferences)}
      />
  );
}
