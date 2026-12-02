"use server";

// Server Actions of project settings → AI pricing (P9.1): add, change and remove the project's own
// LLM prices, and search the price catalog. They re-check their input (a Server Action is a
// public POST endpoint), call the API as the signed-in user and answer a sentence to show, never a
// raw error. Authorization is the API's (manage_capture: project admins, organization owners and
// admins); the catalog search is open to everyone who can see the project.
import { type PriceDraft, checkPriceDraft, pricingError } from "@/lib/ai-pricing";
import { isProjectSlug } from "@/lib/api-keys";
import { type LlmPriceOverride, type PriceCatalog, identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type SavePriceResult = { ok: true; override: LlmPriceOverride } | { ok: false; error: string; code?: string };
export type DeletePriceResult = { ok: true } | { ok: false; error: string; code?: string };
export type SearchCatalogResult = { ok: true; catalog: PriceCatalog } | { ok: false; error: string };

const isID = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);

/** Adds an override to `project` (`id` null) or replaces override `id`, from the form's draft. */
export async function savePriceOverride(project: string, id: string | null, draft: PriceDraft): Promise<SavePriceResult> {
  if (!isProjectSlug(project) || (id !== null && !isID(id))) return { ok: false, error: pricingError("not_found"), code: "not_found" };
  const checked = checkPriceDraft(draft);
  if (!checked.ok) return { ok: false, error: Object.values(checked.errors)[0] ?? pricingError("invalid_request"), code: "invalid_request" };
  return withActionSession(async (session) => {
    try {
      const override = await session.call((o) =>
        id === null ? identity().createPriceOverride(project, checked.body, o) : identity().updatePriceOverride(project, id, checked.body, o),
      );
      return { ok: true, override };
    } catch (err) {
      if (!isApiError(err)) throw err;
      const detail = err.status === 422 ? err.problem?.detail : undefined;
      return { ok: false, error: pricingError(err.code, detail), code: err.code };
    }
  });
}

/** Removes override `id` of `project`; calls price at the list price again. */
export async function deletePriceOverride(project: string, id: unknown): Promise<DeletePriceResult> {
  if (!isProjectSlug(project) || !isID(id)) return { ok: false, error: pricingError("not_found"), code: "not_found" };
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().deletePriceOverride(project, id, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: pricingError(err.code), code: err.code };
    }
  });
}

/** The catalog's list prices whose provider, model or operation contain every word of `q`. */
export async function searchPriceCatalog(project: string, q: unknown): Promise<SearchCatalogResult> {
  if (!isProjectSlug(project) || typeof q !== "string") return { ok: false, error: pricingError("not_found") };
  const words = q.trim().slice(0, 128);
  return withActionSession(async (session) => {
    try {
      const catalog = await session.call((o) => identity().searchPriceCatalog(project, { q: words, limit: 20 }, o));
      return { ok: true, catalog };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: pricingError(err.code) };
    }
  });
}
