// GET /api/projects/{slug}/requests/facets?field=&search=&limit=&offset=&<explore state>: the counts
// beside one of Explore's facets (#1052), and the filter bar's value suggestions (release, commit,
// body./response./query. fields too): requests per value of `field` under every other condition,
// most first, one page (`limit` values from `offset`), from `GET /requests/facets` as the signed-in
// user. `empty=1` (release and commit) also counts the requests without a value, as `empty_count`
// (the Release facet's "No release" row). Answers `{ok: true, values, has_more, empty_count?}` or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { apiQuery, paramsRecord, readExploreUrl, suggestsValues } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const field = sp.get("field") ?? "";
      if (!suggestsValues(field)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid field");
      const search = (sp.get("search") ?? "").trim().slice(0, 256);
      const q = readExploreUrl(paramsRecord(sp));
      // One page: `limit` values (at most 50, the API's; 20 while Path and Consumer search as you
      // type) from `offset`.
      const limit = Math.min(50, Math.max(1, Number.parseInt(sp.get("limit") ?? "", 10) || (search ? 20 : 50)));
      const offset = Math.min(1000, Math.max(0, Number.parseInt(sp.get("offset") ?? "", 10) || 0));
      const empty = sp.get("empty") === "1" && (field === "release" || field === "commit");
      const facets = await session.call((o) =>
        identity().requestFacets(project, { ...apiQuery(q, Date.now()), field, limit, ...(offset ? { offset } : {}), ...(search ? { search } : {}), ...(empty ? { empty } : {}) }, o),
      );
      // The empty value is the "No release" row's, never a value of the list.
      const values = (facets.values ?? []).filter((v) => v.value !== "");
      // An API that does not say has_more: a full page may have more.
      return NextResponse.json(
        { ok: true, values, has_more: facets.has_more ?? values.length >= limit, ...(typeof facets.empty_count === "number" ? { empty_count: facets.empty_count } : {}) },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
