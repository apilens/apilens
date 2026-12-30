// GET /api/projects/{slug}/traces/{trace id}/spans?start=: the spans and logs of one trace, without
// their details, from `GET /traces/{trace_id}/spans` as the signed-in user. With `start` only the
// days around it are read. Answers `{ok: true, trace}` or `{ok: false, code}` (`not_found` when
// neither spans nor logs are stored; `session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { type LightTraceAnswer, checkTraceIds, logTraceFailure, startParam } from "@/lib/trace-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; traceId: string }> }) {
  const { project, traceId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      checkTraceIds(traceId);
      const start = startParam(req.nextUrl.searchParams);
      const trace = await session.call((o) => identity().lightTrace(project, traceId, start, o));
      return NextResponse.json({ ok: true, trace } satisfies LightTraceAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logTraceFailure("trace/spans", err);
      return fromError(err);
    }
  });
}
