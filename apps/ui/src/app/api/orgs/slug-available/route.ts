// GET /api/orgs/slug-available?slug=: can a new organization use this address (#330)? Answers
// `{ok: true, available, suggestions, reason?, same_domain?, yours_deleted?}` from `GET /orgs/slug-available` as the signed-in user, or
// `{ok: false, code}` (`validation_failed` for a slug the API would refuse, `rate_limited`, ...).
// "Name your organization" calls it as the user types, debounced, aborting the previous call.
import { type NextRequest, NextResponse } from "next/server";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { identity } from "@/lib/identity";
import { ORG_SLUG, cleanSuggestions } from "@/lib/org-slug";
import { isSessionExpired, withSession } from "@/lib/server-session";

export async function GET(req: NextRequest) {
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      const slug = req.nextUrl.searchParams.get("slug") ?? "";
      if (!ORG_SLUG.test(slug)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid slug");
      const found = await session.call((o) => identity().orgSlugAvailable(slug, o));
      return NextResponse.json(
        {
          ok: true,
          available: found.available === true,
          suggestions: found.available ? [] : cleanSuggestions(found.suggestions),
          // Why it is not free, whether colleagues use it, and an own deleted org to restore (task 34).
          ...(found.reason ? { reason: found.reason } : {}),
          ...(found.same_domain ? { same_domain: true } : {}),
          ...(found.yours_deleted ? { yours_deleted: found.yours_deleted } : {}),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
