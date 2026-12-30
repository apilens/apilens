// GET /api/projects/{slug}/dependencies?<Dependencies page state>&part=: what the project's requests
// call, from `GET /dependencies` as the signed-in user: the table, and without a kind the summary
// too. `part=summary` gives only the totals, without the kind, for the summary while one is set. Answers `{ok: true,
// requests, request_ms, kinds, dependencies, more, counted}` (counted false when the last 7 days hold
// no dependency at all) or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { parseDependenciesQuery } from "@/lib/dependencies";
import { type DependenciesAnswer, type SummaryAnswer, readDependencies, readSummary } from "@/lib/dependencies-read";
import { paramsRecord } from "@/lib/explore-query";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const summary = req.nextUrl.searchParams.get("part") === "summary";
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseDependenciesQuery(paramsRecord(req.nextUrl.searchParams), "");
      const page = await (summary ? readSummary : readDependencies)(session, project, q);
      return NextResponse.json({ ok: true, ...page } satisfies DependenciesAnswer | SummaryAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure(summary ? "dependencies/summary" : "dependencies", err);
      return fromError(err);
    }
  });
}
