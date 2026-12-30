// GET /api/projects/{slug}/spans/timeline?<Traces page state>: the Spans view's chart, stored spans
// per time bucket, ok and failed, from `GET /spans/timeline` as the signed-in user. The status filter
// is left out, so the legend keeps both counts. Answers `{ok: true, timeline}` or `{ok: false, code}`.
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { spanTimelineParams } from "@/lib/spans";
import { parseTracesQuery } from "@/lib/traces";
import { type SpanTimelineAnswer, logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseTracesQuery(paramsRecord(req.nextUrl.searchParams), "", "spans");
      const timeline = await session.call((o) => identity().spanTimeline(project, spanTimelineParams(q), o));
      return NextResponse.json({ ok: true, timeline } satisfies SpanTimelineAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("spans/timeline", err);
      return fromError(err);
    }
  });
}
