// GET /api/projects/{slug}/spans/attributes?<Traces page state>&key=&search=: the span attribute keys
// (or one key's values) for the filter bar's Span attribute field, from `GET /spans/attributes` as
// the signed-in user. Answers `{ok: true, attributes}` or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import { spanFilterParams } from "@/lib/spans";
import { parseTracesQuery } from "@/lib/traces";
import { type SpanAttributesAnswer, logReadFailure } from "@/lib/traces-read";

const KEY_RE = /^[A-Za-z0-9_.\-/@]{1,128}$/;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const key = sp.get("key") ?? "";
      if (key && !KEY_RE.test(key)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid key");
      const search = (sp.get("search") ?? "").slice(0, 256);
      // The spans the page's filters keep, in either view: a trace's type and consumer do not apply to a span.
      const q = parseTracesQuery(paramsRecord(sp), "", "spans");
      const attributes = await session.call((o) =>
        identity().spanAttributes(project, { ...spanFilterParams(q), ...(key ? { key } : {}), ...(search ? { q: search } : {}), limit: 20 }, o),
      );
      return NextResponse.json({ ok: true, attributes: { ...attributes, values: attributes.values ?? [] } } satisfies SpanAttributesAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("spans/attributes", err);
      return fromError(err);
    }
  });
}
