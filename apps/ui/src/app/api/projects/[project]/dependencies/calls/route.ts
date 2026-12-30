// GET /api/projects/{slug}/dependencies/calls?<Dependencies page state>: stored example calls of the
// state's open dependency, from `GET /dependencies/spans` as the signed-in user. A sample, without
// span attributes. Answers `{ok: true, calls}` or `{ok: false, code}` (422 when no dependency is
// open, `session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { parseDependenciesQuery } from "@/lib/dependencies";
import { type CallsAnswer, readCalls } from "@/lib/dependencies-read";
import { paramsRecord } from "@/lib/explore-query";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const { open, ...q } = parseDependenciesQuery(paramsRecord(req.nextUrl.searchParams), "");
      if (!open) throw new InputError(422, ROUTE_ERROR_CODES.validation, "no dependency");
      const calls = await readCalls(session, project, { ...q, open });
      return NextResponse.json({ ok: true, calls } satisfies CallsAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("dependencies/calls", err);
      return fromError(err);
    }
  });
}
