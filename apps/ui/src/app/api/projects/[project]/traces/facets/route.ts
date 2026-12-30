// GET /api/projects/{slug}/traces/facets?field=&search=&<Traces page state>: one facet of the trace
// list's panel, from `GET /traces/facets` as the signed-in user. Answers `{ok: true, facet}` or
// `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { type TraceFacet, type TraceFacetField, identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { listParams, parseTracesQuery } from "@/lib/traces";
import { logReadFailure } from "@/lib/traces-read";

const FIELDS: readonly TraceFacetField[] = ["status", "kind", "app", "endpoint"];

export type FacetAnswer = { ok: true; facet: TraceFacet };

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const field = sp.get("field") as TraceFacetField;
      if (!FIELDS.includes(field)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid field");
      const search = (sp.get("search") ?? "").slice(0, 256);
      const limit = Math.min(50, Math.max(1, Number(sp.get("limit")) || 10));
      const { sort: _sort, limit: _page, ...filters } = listParams(parseTracesQuery(paramsRecord(sp), ""));
      const facet = await session.call((o) => identity().traceFacet(project, { ...filters, field, limit, ...(search ? { q: search } : {}) }, o));
      return NextResponse.json({ ok: true, facet } satisfies FacetAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/facets", err);
      return fromError(err);
    }
  });
}
