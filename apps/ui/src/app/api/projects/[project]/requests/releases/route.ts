// GET /api/projects/{slug}/requests/releases?<explore state>: the releases first seen in Explore's
// window under its conditions, each at its deploy or its first request, from `GET /requests/releases`
// as the signed-in user: the status chart's release markers. Answers `{ok: true, releases}` or
// `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { apiQuery, paramsRecord, readExploreUrl } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = readExploreUrl(paramsRecord(req.nextUrl.searchParams));
      const out = await session.call((o) => identity().requestReleases(project, apiQuery(q, Date.now()), o));
      return NextResponse.json({ ok: true, releases: out.releases ?? [] }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
