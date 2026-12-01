// GET /api/projects/{slug}/ai-presence: whether the project has any LLM call (ADR 0011), which
// offers the sidebar's AI view. Answers `{ok: true, has_calls}` from `GET /ai/presence` as the
// signed-in user, or `{ok: false, code}` (`session_expired` with 401). The sidebar offers nothing
// unless the answer is ok.
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const res = await session.call((o) => identity().aiPresence(project, o));
      return NextResponse.json({ ok: true, has_calls: res?.has_calls === true }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
