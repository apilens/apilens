// GET /api/projects/{slug}/traces/{trace id}/search?q=&start=: the spans of one trace that match a
// text, from `GET /traces/{trace_id}/search` as the signed-in user. Answers `{ok: true, matches}` or
// `{ok: false, code}` (`session_expired` with 401). The text can hold customer data: it is not logged.
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { MAX_FIND, MIN_FIND } from "@/lib/trace";
import { type TraceMatchesAnswer, checkTraceIds, logTraceFailure, startParam } from "@/lib/trace-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; traceId: string }> }) {
  const { project, traceId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      checkTraceIds(traceId);
      const start = startParam(req.nextUrl.searchParams);
      const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
      const length = [...q].length;
      if (length < MIN_FIND || length > MAX_FIND) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid search text");
      const matches = await session.call((o) => identity().findTraceSpans(project, traceId, q, start, o));
      return NextResponse.json({ ok: true, matches } satisfies TraceMatchesAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logTraceFailure("trace/search", err);
      return fromError(err);
    }
  });
}
