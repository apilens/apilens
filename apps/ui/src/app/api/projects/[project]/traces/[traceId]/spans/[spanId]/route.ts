// GET /api/projects/{slug}/traces/{trace id}/spans/{span id}?start=: one span with everything stored
// for it (attributes, events, status message), from `GET /traces/{trace_id}/spans/{span_id}` as the
// signed-in user, for the waterfall's span panel. Answers `{ok: true, span}` or `{ok: false, code}`
// (`not_found` when the span is not stored; `session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { type TraceSpanAnswer, checkTraceIds, logTraceFailure, startParam } from "@/lib/trace-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; traceId: string; spanId: string }> }) {
  const { project, traceId, spanId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      checkTraceIds(traceId, spanId);
      const start = startParam(req.nextUrl.searchParams);
      const read = await session.call((o) => identity().traceSpan(project, traceId, spanId, start, o));
      return NextResponse.json({ ok: true, span: read.span } satisfies TraceSpanAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logTraceFailure("trace/span", err);
      return fromError(err);
    }
  });
}
