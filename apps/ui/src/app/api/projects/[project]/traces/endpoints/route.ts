// GET /api/projects/{slug}/traces/endpoints?<Traces page state>: the endpoints of the page's time,
// environment and app, for its Endpoint filter, from `GET /traffic/endpoints` as the signed-in user.
// Each method and path once, busiest first, without counts: they would count requests, not stored
// traces. Answers `{ok: true, endpoints, capped}` (capped when less busy ones
// may be missing) or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { endpointOptions, parseTracesQuery, scopeParams } from "@/lib/traces";
import { type EndpointsAnswer, logReadFailure } from "@/lib/traces-read";
import { ENDPOINTS_LIMIT } from "@/lib/traffic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseTracesQuery(paramsRecord(req.nextUrl.searchParams), "");
      const { endpoints } = await session.call((o) => identity().listEndpoints(project, { ...scopeParams(q), limit: ENDPOINTS_LIMIT }, o));
      const all = endpoints ?? [];
      return NextResponse.json({ ok: true, endpoints: endpointOptions(all), capped: all.length >= ENDPOINTS_LIMIT } satisfies EndpointsAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/endpoints", err);
      return fromError(err);
    }
  });
}
