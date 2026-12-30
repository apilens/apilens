// GET /api/projects/{slug}/spans?<Traces page state>&cursor=: one page of the Spans view's stored
// spans, from `GET /spans` as the signed-in user. Answers `{ok: true, ...page}` or `{ok: false, code}`
// (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { spanListParams } from "@/lib/spans";
import { parseTracesQuery } from "@/lib/traces";
import { type SpanListAnswer, logReadFailure } from "@/lib/traces-read";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const cursor = (sp.get("cursor") ?? "").slice(0, 512);
      const q = parseTracesQuery(paramsRecord(sp), "", "spans");
      const page = await session.call((o) => identity().spanList(project, spanListParams(q, cursor), o));
      return NextResponse.json({ ok: true, ...page, spans: page.spans ?? [] } satisfies SpanListAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("spans", err);
      return fromError(err);
    }
  });
}
