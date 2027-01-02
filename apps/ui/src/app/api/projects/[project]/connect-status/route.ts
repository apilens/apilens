// GET /api/projects/{slug}/connect-status?app=<name>&since=<iso>&env=<name>: where the "Connect an
// app" wizard's app is, polled every few seconds by step 3. Answers `{ok: true, app, connected,
// received, rejection}` (see ConnectStatusBody in lib/connect.ts) as the signed-in user, or
// `{ok: false, code}` (`session_expired` with 401). `app` is the app the name maps to; with `since`
// (when step 3 opened), `connected` is whether its SDK sent anything after it and `received`
// whether a request arrived after it in `env`, so an app that already had traffic doesn't look
// installed. `rejection` is today's refusal of that name by the ingest edge (the key may not create
// apps, the app was deleted, the key may not send for the environment), left out once the app
// connected after it. Without `since` it answers for the last hour, as before.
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
      const sp = req.nextUrl.searchParams;
      const slug = appSlug(sp.get("app") ?? "");
      if (!slug) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid app");
      const since = sinceOf(sp.get("since"));
      const env = (sp.get("env") ?? "").trim().slice(0, 64) || undefined;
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
      const connected = Boolean(app && (!since || (app.last_seen_at && Date.parse(app.last_seen_at) >= Date.parse(since))));
      let received = false;
      if (app && connected) {
        const scope = since ? { from: since, to: new Date().toISOString(), app: app.id, env } : { range: "1h" as const, app: app.id, env };
        const summary = await session.call((o) => identity().trafficSummary(project, scope, o));
        received = summary.requests > 0;
      }
      // Today's counters have no time: a refusal from before the app connected is history.
      const refused = since && connected ? undefined : (rejections?.rejections ?? []).find((r) => r.app === slug);
      const body: ConnectStatusBody = {
        app: app ? { id: app.id, slug: app.slug, name: app.name } : null,
        connected,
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

/** `since` as an RFC 3339 time within the last day (a minute earlier, for clock skew), or undefined. */
function sinceOf(raw: string | null): string | undefined {
  const t = raw ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(t) || t > Date.now() + 60_000 || t < Date.now() - 86_400_000) return undefined;
  return new Date(t - 60_000).toISOString();
}
