// GET /api/projects/{slug}/logs/{id}: one log with every attribute and the request it was written
// in (ADR 0025), from `GET /logs/{id}` as the signed-in user. Answers `{ok: true, detail}` or
// `{ok: false, code}` (`not_found` for an unknown or another project's id; `session_expired` with
// 401). The Logs drawer reads it when a row opens.
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";

/** Log ids are base64url, at most 256 characters as the API takes them. */
const LOG_ID = /^[A-Za-z0-9_-]{1,256}$/;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; id: string }> }) {
  const { project, id } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      if (!LOG_ID.test(id)) throw new InputError(404, "not_found", "log not found");
      const detail = await session.call((o) => identity().getLog(project, id, o));
      return NextResponse.json({ ok: true, detail }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
