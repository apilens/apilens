// GET /api/projects/{slug}/connect-status?app=<name>: where the "Connect an app" wizard's app is,
// polled every few seconds by step 3. Answers `{ok: true, app, received, rejection}` (see
// ConnectStatusBody in lib/connect.ts) as the signed-in user, or `{ok: false, code}`
// (`session_expired` with 401). `app` is the app the name maps to once the SDK has started and
// created it; `received` is whether it has requests in the last hour; `rejection` is today's
// refusal of that name by the ingest edge (the key may not create apps, the app was deleted, ...).
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { type ConnectStatusBody, appSlug } from "@/lib/connect";
import { identity } from "@/lib/identity";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const slug = appSlug(req.nextUrl.searchParams.get("app") ?? "");
      if (!slug) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid app");
      const [apps, rejections] = await Promise.all([
        session.call((o) => identity().listManagedApps(project, o)),
        // Counters may be missing (no Valkey): no rejection is then the honest answer.
        session.call((o) => identity().appRejections(project, 1, o)).catch((err) => {
          if (isSessionExpired(err)) throw err;
          return null;
        }),
      ]);
      const found = (apps.apps ?? []).find((a) => a.slug === slug && a.state !== "deleted" && !a.deleted_at);
      const app = found?.merged_into ? (apps.apps ?? []).find((a) => a.id === found.merged_into) ?? found : found;
      let received = false;
      if (app) {
        const summary = await session.call((o) => identity().trafficSummary(project, { range: "1h", app: app.id }, o));
        received = summary.requests > 0;
      }
      const refused = (rejections?.rejections ?? []).find((r) => r.app === slug);
      const body: ConnectStatusBody = {
        app: app ? { id: app.id, slug: app.slug, name: app.name } : null,
        received,
        rejection: refused ? { reason: refused.reason, records: refused.records } : null,
      };
      return NextResponse.json({ ok: true, ...body }, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
