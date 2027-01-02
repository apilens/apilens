// GET /api/projects/{slug}/dependencies/detail?<Dependencies page state>&part=overview|endpoints|apps:
// one tab of the drawer for the state's open dependency, as the signed-in user. Answers `{ok: true,
// ...}` or `{ok: false, code}` (422 when no single dependency is open or the part is unknown,
// `session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { isGrouped, parseDependenciesQuery } from "@/lib/dependencies";
import { type AppCallsAnswer, type EndpointsAnswer, type OverviewAnswer, readAppCalls, readEndpoints, readOverview } from "@/lib/dependencies-read";
import { paramsRecord } from "@/lib/explore-query";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { logReadFailure } from "@/lib/traces-read";

const PARTS = ["overview", "endpoints", "apps"] as const;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const part = PARTS.find((p) => p === req.nextUrl.searchParams.get("part"));
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      if (!part) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid part");
      const { open, ...q } = parseDependenciesQuery(paramsRecord(req.nextUrl.searchParams), "");
      // Many small dependencies counted together have no single name to read by.
      if (!open || isGrouped(open)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "no dependency");
      const state = { ...q, open };
      const answer: OverviewAnswer | EndpointsAnswer | AppCallsAnswer =
        part === "overview"
          ? { ok: true, ...(await readOverview(session, project, state)) }
          : part === "endpoints"
            ? { ok: true, ...(await readEndpoints(session, project, state)) }
            : { ok: true, ...(await readAppCalls(session, project, state)) };
      return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure(`dependencies/detail/${part ?? "?"}`, err);
      return fromError(err);
    }
  });
}
