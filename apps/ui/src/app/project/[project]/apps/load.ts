import "server-only";
import { notFound } from "next/navigation";
import { appsHref, parseAppsFilter } from "@/lib/apps";
import { getContext, getSession } from "@/lib/auth/server";
import { type AppsTraffic, type CallOptions, type RequestFacets, identity, isApiError } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import { DEFAULT_RANGE, TRAFFIC_RANGES, parseTrafficQuery } from "@/lib/traffic";

type SearchParams = Record<string, string | string[] | undefined>;

/** What both Apps pages read: the scope (Traffic's defaults), every app, and the environments with requests. */
export async function loadApps(project: string, raw: SearchParams, slug?: string) {
  const filter = parseAppsFilter(raw);
  const next = appsHref(project, { ...parseTrafficQuery(raw), ...filter }, slug);
  /** One read as the signed-in user: the answer, or null when the API could not answer. */
  const read = async <T>(fn: (o: CallOptions & { accessToken: string }) => Promise<T>): Promise<T | null> => {
    const session = await getSession();
    try {
      return await session.call(fn);
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(next);
      if (isApiError(err)) return null;
      throw err;
    }
  };
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  const environments = found.project.environments ?? [];
  const { params, envExplicit } = await withScopeDefaults(raw, {
    environments,
    firstAt: async () => (await read((o) => identity().ingestStatus(project, o)))?.first_at,
    ranges: TRAFFIC_RANGES,
    fallbackRange: DEFAULT_RANGE,
  });
  const q = { ...parseTrafficQuery(params), ...filter };
  const window = q.from && q.to ? { from: q.from, to: q.to } : {};
  const [traffic, envs] = await Promise.all([
    read<AppsTraffic>((o) => identity().appsTraffic(project, { range: q.range, env: q.env || undefined, ...window }, o)),
    read<RequestFacets>((o) => identity().requestFacets(project, { range: q.range, field: "env", limit: 20, ...window }, o)),
  ]);
  return { read, context, environments, envExplicit, q, window, traffic, envCounts: envs ? (envs.values ?? []) : null };
}
