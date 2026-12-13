// GET /api/projects/{slug}/logs?<logs state>: one page of the project's logs (ADR 0025), newest
// first, from `GET /logs` as the signed-in user, with the Logs page's URL state (range, env, q,
// level, filter, col, cursor). Answers `{ok: true, logs, next_cursor}` or `{ok: false, code}`
// (`session_expired` with 401). The drawer's Trace tab and Live read it.
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { logsParams, parseLogsQuery } from "@/lib/logs";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const limit = Math.min(500, Math.max(1, Number(sp.get("limit")) || 200));
      const q = parseLogsQuery(paramsRecord(sp));
      const page = await session.call((o) => identity().logs(project, { ...logsParams(q), limit }, o));
      return NextResponse.json({ ok: true, logs: page.logs ?? [], next_cursor: page.next_cursor ?? "" }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
