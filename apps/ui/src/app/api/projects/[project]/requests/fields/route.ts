// GET /api/projects/{slug}/requests/fields?method=&path=&search=&limit=: the searchable fields the
// project's requests carry (query., body., response.), most seen first, from `GET /requests/fields`
// as the signed-in user; method and path narrow to one endpoint. For the filter bar's field list.
// Answers `{ok: true, fields}` or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";

const METHOD_RE = /^[A-Za-z]{1,16}$/;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const method = (sp.get("method") ?? "").trim();
      const path = (sp.get("path") ?? "").trim();
      if (method && !METHOD_RE.test(method)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid method");
      if (path && (!path.startsWith("/") || path.length > 1024)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid path");
      const search = (sp.get("search") ?? "").trim().slice(0, 256);
      const limit = Math.min(200, Math.max(1, Number.parseInt(sp.get("limit") ?? "", 10) || 100));
      const out = await session.call((o) =>
        identity().requestFields(project, { ...(method ? { method } : {}), ...(path ? { path } : {}), ...(search ? { search } : {}), limit }, o),
      );
      return NextResponse.json({ ok: true, fields: out.fields ?? [] }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
