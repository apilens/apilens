// GET /api/projects/{slug}/traces/{trace id}/logs/{log id}: one log of this trace in full, from
// `GET /logs/{id}` as the signed-in user. Answers `{ok: true, log}` or `{ok: false, code}`
// (`not_found` when it is not stored or belongs to another trace; `session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { type TraceLogAnswer, checkTraceIds, logTraceFailure } from "@/lib/trace-read";

/** Log ids are base64url, at most 256 characters as the API takes them. */
const LOG_ID = /^[A-Za-z0-9_-]{1,256}$/;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; traceId: string; logId: string }> }) {
  const { project, traceId, logId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      checkTraceIds(traceId);
      if (!LOG_ID.test(logId)) throw new InputError(404, "not_found", "log not found");
      const log = await session.call((o) => identity().getLog(project, logId, o));
      if (log.log.trace_id !== traceId) throw new InputError(404, "not_found", "log not found");
      return NextResponse.json({ ok: true, log } satisfies TraceLogAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logTraceFailure("trace/log", err);
      return fromError(err);
    }
  });
}
