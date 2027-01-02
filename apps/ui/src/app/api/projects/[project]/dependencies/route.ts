// GET /api/projects/{slug}/dependencies?<Dependencies page state>&part=: what the project's requests
// call, from `GET /dependencies` as the signed-in user: the table, and without a kind the summary
// too. `part=summary` gives only the totals, without the kind, for the summary while one is set;
// `part=timeseries` the request time over the range (own code and each kind); `part=apps` each app's
// calls, for the sidebar's App counts. Answers `{ok: true,
// requests, request_ms, kinds, dependencies, more, counted}` (counted false when the last 7 days hold
// no dependency at all) or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { parseDependenciesQuery } from "@/lib/dependencies";
import {
  type AppsAnswer,
  type DependenciesAnswer,
  type LatencyAnswer,
  type SummaryAnswer,
  type TimeseriesAnswer,
  readApps,
  readDependencies,
  readLatency,
  readSummary,
  readTimeseries,
} from "@/lib/dependencies-read";
import { paramsRecord } from "@/lib/explore-query";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { logReadFailure } from "@/lib/traces-read";

const PARTS = ["summary", "timeseries", "apps", "latency"] as const;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const asked = req.nextUrl.searchParams.get("part") ?? "";
  const part = PARTS.find((p) => p === asked) ?? "";
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseDependenciesQuery(paramsRecord(req.nextUrl.searchParams), "");
      if (asked && !part) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid part");
      const answer: DependenciesAnswer | SummaryAnswer | TimeseriesAnswer | AppsAnswer | LatencyAnswer =
        part === "latency"
          ? { ok: true, dependencies: await readLatency(session, project, q) }
          : part === "timeseries"
          ? { ok: true, ...(await readTimeseries(session, project, q)) }
          : part === "apps"
            ? { ok: true, apps: await readApps(session, project, q) }
            : { ok: true, ...(await (part === "summary" ? readSummary : readDependencies)(session, project, q)) };
      return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure(part ? `dependencies/${part}` : "dependencies", err);
      return fromError(err);
    }
  });
}
