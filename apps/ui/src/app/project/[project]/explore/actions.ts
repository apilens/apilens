"use server";

// Server Actions of Explore's saved views (Figma 5.1 Final · Explore, Views): save the page's
// state as a new view, save changes to one (its filters, name or who sees it), and delete one.
// Each re-checks its input (a Server Action is a public POST endpoint), calls the API as the
// signed-in user and answers a sentence to show, never a raw error.
import { revalidatePath } from "next/cache";
import { isProjectSlug } from "@/lib/api-keys";
import { exploreUrl, readExploreUrl } from "@/lib/explore-query";
import { VIEW_NAME_MAX, viewQuery } from "@/lib/explore-views";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export type ExploreViewResult = { ok: true; id: string } | { ok: false; error: string };

// The server checks a view's filter conditions before saving it (ADR 0027) and names the one it refused.
const refused = (err: { problem: { detail?: string } | null; message: string }) =>
  `This view’s filters can’t be saved: ${err.problem?.detail ?? err.message}`;

const said = (status: number): string =>
  status === 409
    ? "You already have a view with this name. Pick another name."
    : status === 403 || status === 401
      ? "You can’t save views in this project."
      : status === 404
        ? "This view no longer exists."
        : "The view couldn’t be saved just now. Try again.";

/** The page's state, parsed and written again, so only what Explore understands is kept. */
function keptQuery(query: unknown): string {
  const raw = typeof query === "string" ? query.slice(0, 8192) : "";
  const sp = new URLSearchParams(raw);
  return viewQuery(readExploreUrl(Object.fromEntries([...new Set(sp.keys())].map((k) => [k, sp.getAll(k)]))));
}

const cleanName = (name: unknown) => (typeof name === "string" ? name.trim().slice(0, VIEW_NAME_MAX) : "");

export async function saveExploreView(project: unknown, name: unknown, query: unknown, shared: unknown): Promise<ExploreViewResult> {
  if (!isProjectSlug(project)) return { ok: false, error: said(404) };
  const n = cleanName(name);
  if (!n) return { ok: false, error: "Give the view a name." };
  const filter = { query: keptQuery(query) };
  return withActionSession(async (s) => {
    try {
      const v = await s.call((o) => identity().createSavedView(project, { name: n, surface: "explore", filter, shared: shared === true }, o));
      revalidatePath(exploreUrl(project, {}));
      return { ok: true, id: v.id };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: err.status === 422 ? refused(err) : said(err.status) };
    }
  });
}

export async function updateExploreView(project: unknown, id: unknown, name: unknown, query: unknown, shared: unknown): Promise<ExploreViewResult> {
  if (!isProjectSlug(project) || typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: said(404) };
  const n = cleanName(name);
  if (!n) return { ok: false, error: "Give the view a name." };
  const filter = { query: keptQuery(query) };
  return withActionSession(async (s) => {
    try {
      const v = await s.call((o) => identity().updateSavedView(project, id, { name: n, filter, shared: shared === true }, o));
      revalidatePath(exploreUrl(project, {}));
      return { ok: true, id: v.id };
    } catch (err) {
      if (!isApiError(err)) throw err;
      if (err.status === 422) return { ok: false, error: refused(err) };
      return { ok: false, error: err.status === 403 ? "Only its creator or a project admin can change this view." : said(err.status) };
    }
  });
}

export async function deleteExploreView(project: unknown, id: unknown): Promise<ExploreViewResult> {
  if (!isProjectSlug(project) || typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: said(404) };
  return withActionSession(async (s) => {
    try {
      await s.call((o) => identity().deleteSavedView(project, id, o));
      revalidatePath(exploreUrl(project, {}));
      return { ok: true, id };
    } catch (err) {
      if (!isApiError(err)) throw err;
      if (err.status === 404) return { ok: true, id };
      return { ok: false, error: err.status === 403 ? "Only its creator or a project admin can delete this view." : "The view couldn’t be deleted just now. Try again." };
    }
  });
}
