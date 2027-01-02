"use server";

// Server Actions of the Dependencies page's saved views: save the page's state as a new view, change
// one (its filters, name or who sees it), and delete one, on surface "dependencies". Each re-checks its
// input (a Server Action is a public POST endpoint), calls the API as the signed-in user and answers
// a sentence to show, never a raw error.
import { revalidatePath } from "next/cache";
import { isProjectSlug } from "@/lib/api-keys";
import { VIEW_NAME_MAX } from "@/lib/explore-views";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";
import { dependencyViewQuery } from "@/lib/dependency-views";

export type DependenciesViewResult = { ok: true; id: string } | { ok: false; error: string };

const said = (status: number): string =>
  status === 409
    ? "You already have a view with this name. Pick another name."
    : status === 403 || status === 401
      ? "You can’t save views in this project."
      : status === 404
        ? "This view no longer exists."
        : "The view couldn’t be saved just now. Try again.";

const cleanName = (name: unknown) => (typeof name === "string" ? name.trim().slice(0, VIEW_NAME_MAX) : "");
const isViewId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
/** The page's state, parsed and written again, so only what Dependencies understands is kept. */
const keptQuery = (query: unknown) => dependencyViewQuery(typeof query === "string" ? query.slice(0, 8192) : "");
const dependenciesPath = (project: string) => `/project/${project}/dependencies`;

export async function saveDependenciesView(project: unknown, name: unknown, query: unknown, shared: unknown): Promise<DependenciesViewResult> {
  if (!isProjectSlug(project)) return { ok: false, error: said(404) };
  const n = cleanName(name);
  if (!n) return { ok: false, error: "Give the view a name." };
  return withActionSession(async (s) => {
    try {
      const v = await s.call((o) => identity().createSavedView(project, { name: n, surface: "dependencies", filter: { query: keptQuery(query) }, shared: shared === true }, o));
      revalidatePath(dependenciesPath(project));
      return { ok: true, id: v.id };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: said(err.status) };
    }
  });
}

export async function updateDependenciesView(project: unknown, id: unknown, name: unknown, query: unknown, shared: unknown): Promise<DependenciesViewResult> {
  if (!isProjectSlug(project) || !isViewId(id)) return { ok: false, error: said(404) };
  const n = cleanName(name);
  if (!n) return { ok: false, error: "Give the view a name." };
  return withActionSession(async (s) => {
    try {
      const v = await s.call((o) => identity().updateSavedView(project, id, { name: n, filter: { query: keptQuery(query) }, shared: shared === true }, o));
      revalidatePath(dependenciesPath(project));
      return { ok: true, id: v.id };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: err.status === 403 ? "Only its creator or a project admin can change this view." : said(err.status) };
    }
  });
}

export async function deleteDependenciesView(project: unknown, id: unknown): Promise<DependenciesViewResult> {
  if (!isProjectSlug(project) || !isViewId(id)) return { ok: false, error: said(404) };
  return withActionSession(async (s) => {
    try {
      await s.call((o) => identity().deleteSavedView(project, id, o));
      revalidatePath(dependenciesPath(project));
      return { ok: true, id };
    } catch (err) {
      if (!isApiError(err)) throw err;
      if (err.status === 404) return { ok: true, id };
      return { ok: false, error: err.status === 403 ? "Only its creator or a project admin can delete this view." : "The view couldn’t be deleted just now. Try again." };
    }
  });
}
