// GET /api/projects/{slug}/traces/span-usual?service=&name=&kind=&env=&at=: how a span usually runs,
// for its details' "faster than usual" line: the row of `GET /traces/span-stats` with this service,
// kind and exact name, over the day either side of the span. Answers `{ok: true, usual}` (null when
// no such spans are stored) or `{ok: false, code}` (`session_expired` with 401).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { windowAround } from "@/lib/explore-detail";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";
import type { SpanUsualAnswer } from "@/lib/span-panel";
import { logReadFailure } from "@/lib/traces-read";

/** The span-stats name search takes this much of a name; the exact name is matched after. */
const NAME_SEARCH = 256;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const service = (sp.get("service") ?? "").slice(0, 256);
      const name = (sp.get("name") ?? "").slice(0, 4096);
      const kind = (sp.get("kind") ?? "").slice(0, 32);
      const env = (sp.get("env") ?? "").slice(0, 128);
      const window = windowAround(sp.get("at") ?? "", 24 * 60);
      if (!name || !window) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid span");
      const stats = await session.call((o) => identity().spanStats(project, { ...window, ...(env ? { env } : {}), ...(kind ? { kind } : {}), q: name.slice(0, NAME_SEARCH), sort: "estimated_count", limit: 100 }, o));
      const row = (stats.spans ?? []).find((r) => r.name === name && r.service_name === service) ?? null;
      const usual = row ? { avg_ms: row.avg_ms, p50_ms: row.p50_ms, p95_ms: row.p95_ms, samples: row.samples, reliability: row.reliability } : null;
      return NextResponse.json({ ok: true, usual } satisfies SpanUsualAnswer, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      logReadFailure("traces/span-usual", err);
      return fromError(err);
    }
  });
}
