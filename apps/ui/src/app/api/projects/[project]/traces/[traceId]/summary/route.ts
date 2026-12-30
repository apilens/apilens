// GET /api/projects/{slug}/traces/{trace id}/summary?start=: what one trace is, in numbers, from
// `GET /traces/{trace_id}/summary` as the signed-in user. Answers `{ok: true, summary}` or
// `{ok: false, code}` (`not_found` when nothing is stored; `session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { type TraceSummaryAnswer, checkTraceIds, logTraceFailure, readSummary, startParam } from "@/lib/trace-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; traceId: string }> }) {
  const { project, traceId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      checkTraceIds(traceId);
      const start = startParam(req.nextUrl.searchParams);
      const summary = await readSummary(session, project, traceId, start);
      return NextResponse.json({ ok: true, summary } satisfies TraceSummaryAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logTraceFailure("trace/summary", err);
      return fromError(err);
    }
  });
}
