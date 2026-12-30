// GET /api/projects/{slug}/traces/{trace id}/search?q=&start=: the spans of one trace whose name,
// attributes or exception hold the text, from `GET /traces/{trace_id}/search` as the signed-in user,
// for the waterfall's search. Answers `{ok: true, matches}` or `{ok: false, code}` (`session_expired`
// with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { type TraceMatchesAnswer, checkTraceIds, logTraceFailure, startParam } from "@/lib/trace-read";

/** The API's bounds on the text. */
const MIN_CHARS = 2;
const MAX_CHARS = 256;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; traceId: string }> }) {
  const { project, traceId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      checkTraceIds(traceId);
      const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
      if (q.length < MIN_CHARS || q.length > MAX_CHARS) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid q");
      const start = startParam(req.nextUrl.searchParams);
      const matches = await session.call((o) => identity().traceFind(project, traceId, q, start, o));
      return NextResponse.json({ ok: true, matches } satisfies TraceMatchesAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logTraceFailure("trace/search", err);
      return fromError(err);
    }
  });
}
