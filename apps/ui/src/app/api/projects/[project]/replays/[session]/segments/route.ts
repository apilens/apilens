// GET /api/projects/{slug}/replays/{session}/segments?from=N: the recorder events of a session
// replay (ADR 0020) from segment N on, for the player, from `GET /rum/replays/{session}/segments`
// as the signed-in user. Answers `{ok: true, segments: [{segment_id, events}], next}` (`next` is
// null when no stored segment follows) or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { isSessionId } from "@/lib/replays";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string; session: string }> }) {
  const { project, session: sessionId } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      if (!isSessionId(sessionId)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid session");
      const from = Math.min(4000, Math.max(0, Number.parseInt(req.nextUrl.searchParams.get("from") ?? "", 10) || 0));
      const page = await session.call((o) => identity().rumReplaySegments(project, sessionId, { from }, o));
      return NextResponse.json({ ok: true, segments: page.segments ?? [], next: page.next ?? null }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
