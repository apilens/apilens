// GET /api/projects/{slug}/traces/timeline?<Traces page state>: the stored traces per time bucket,
// OK or failed, from `GET /traces/timeline` as the signed-in user. The status filter is left out, so
// the legend keeps both counts. Answers `{ok: true, timeline}` or `{ok: false, code}`
// (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { parseTracesQuery, timelineParams } from "@/lib/traces";
import { type TimelineAnswer, logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseTracesQuery(paramsRecord(req.nextUrl.searchParams), "");
      const timeline = await session.call((o) => identity().traceTimeline(project, timelineParams(q), o));
      return NextResponse.json({ ok: true, timeline } satisfies TimelineAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/timeline", err);
      return fromError(err);
    }
  });
}
