// GET /api/projects/{slug}/traces/histogram?<Traces page state>: the stored traces per duration
// bucket, from `GET /traces/histogram` as the signed-in user. The duration filter is left out, so a
// selected bar is drawn among the others. Answers `{ok: true, histogram}` or `{ok: false, code}`
// (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { histogramParams, parseTracesQuery } from "@/lib/traces";
import { type HistogramAnswer, logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseTracesQuery(paramsRecord(req.nextUrl.searchParams), "");
      const histogram = await session.call((o) => identity().traceHistogram(project, histogramParams(q), o));
      return NextResponse.json({ ok: true, histogram } satisfies HistogramAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/histogram", err);
      return fromError(err);
    }
  });
}
