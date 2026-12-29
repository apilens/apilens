"use server";

// Server Action of project settings → Inbound filters: replaces the project's inbound filters. It
// re-checks its input (a Server Action is a public POST endpoint), calls the API as the signed-in
// user and answers a sentence to show, never a raw error. Authorization is the API's (project
// admins and editors). When the API refuses an entry, `row` names it.
import { isProjectSlug } from "@/lib/api-keys";
import { type InboundFilters, identity, isApiError } from "@/lib/identity";
import { type ListKey, checkFilters, inboundFiltersError, rowOfDetail } from "@/lib/inbound-filters";
import { withActionSession } from "@/lib/server-session";

export type SaveInboundFiltersResult =
  | { ok: true; filters: InboundFilters }
  | { ok: false; error: string; code?: string; row?: { key: ListKey; index: number; reason: string } };

/** Saves `input` as the inbound filters of `project`. */
export async function saveInboundFilters(project: string, input: unknown): Promise<SaveInboundFiltersResult> {
  if (!isProjectSlug(project)) return { ok: false, error: inboundFiltersError("not_found"), code: "not_found" };
  const checked = checkFilters(input);
  if (!checked.ok) return { ok: false, error: checked.error, code: "invalid_request" };
  return withActionSession(async (session) => {
    try {
      const filters = await session.call((o) => identity().putInboundFilters(project, checked.filters, o));
      return { ok: true, filters };
    } catch (err) {
      if (!isApiError(err)) throw err;
      const row = err.code === "invalid_request" ? rowOfDetail(err.problem?.detail) : null;
      return { ok: false, error: inboundFiltersError(err.code), code: err.code, ...(row ? { row } : {}) };
    }
  });
}
