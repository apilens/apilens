// GET /api/projects/{slug}/traces/shapes?trace_id=…&<Traces page state>: the spans of up to 100 of
// the listed traces, for the list's Timeline cells, from `GET /traces/shapes` as the signed-in user.
// Answers `{ok: true, traces}` or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { parseTracesQuery, scopeParams } from "@/lib/traces";
import { type ShapesAnswer, logReadFailure } from "@/lib/traces-read";

const TRACE_ID = /^[0-9a-f]{32}$/;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const ids = [...new Set(sp.getAll("trace_id").map((v) => v.toLowerCase()))].filter((v) => TRACE_ID.test(v));
      if (ids.length === 0 || ids.length > 100) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid trace_id");
      const { app: _app, ...scope } = scopeParams(parseTracesQuery(paramsRecord(sp), ""));
      const a = await session.call((o) => identity().traceShapes(project, { ...scope, trace_id: ids }, o));
      return NextResponse.json({ ok: true, traces: a.traces ?? [] } satisfies ShapesAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/shapes", err);
      return fromError(err);
    }
  });
}
