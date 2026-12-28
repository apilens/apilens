// GET /api/projects/{slug}/traces/spans?<Traces page state>: at most 100 traces with a stored span
// whose name contains `q`, slowest match first, from `GET /traces/spans` as the signed-in user. The
// filters a span search cannot use are left out. Answers `{ok: true, traces, more}` or
// `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { parseTracesQuery, searchParams } from "@/lib/traces";
import { type SpanSearchAnswer, logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const q = parseTracesQuery(paramsRecord(req.nextUrl.searchParams), "");
      if (!q.q) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid search");
      const found = await session.call((o) => identity().spanSearch(project, searchParams(q), o));
      return NextResponse.json({ ok: true, traces: found.traces ?? [], more: found.more } satisfies SpanSearchAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/spans", err);
      return fromError(err);
    }
  });
}
