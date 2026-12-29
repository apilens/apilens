// GET /api/projects/{slug}/traces?<Traces page state>&cursor=: one page of the stored traces, from
// `GET /traces` as the signed-in user. Answers `{ok: true, traces, total, next_cursor, stored}`
// (next_cursor "" on the last page; stored false when the last 7 days hold no trace at all) or
// `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { parseTracesQuery } from "@/lib/traces";
import { type TraceListAnswer, logReadFailure, readTraces } from "@/lib/traces-read";

const CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const cursor = sp.get("cursor") ?? "";
      if (cursor && !CURSOR_RE.test(cursor)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid cursor");
      const page = await readTraces(session, project, parseTracesQuery(paramsRecord(sp), ""), cursor);
      return NextResponse.json({ ok: true, ...page } satisfies TraceListAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces", err);
      return fromError(err);
    }
  });
}
