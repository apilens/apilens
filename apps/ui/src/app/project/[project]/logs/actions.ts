"use server";

// Server Actions of the Logs page (ADR 0025): save the page's state as a view, and delete one.
// Each re-checks its input (a Server Action is a public POST endpoint), calls the API as the
// signed-in user and answers a sentence to show, never a raw error.
import { revalidatePath } from "next/cache";
import { isProjectSlug } from "@/lib/api-keys";
import { identity, isApiError } from "@/lib/identity";
import { VIEW_NAME_MAX, logsHref, parseLogsQuery, viewQuery } from "@/lib/logs";
import { withActionSession } from "@/lib/server-session";

export type ViewActionResult = { ok: true } | { ok: false; error: string };

const said = (status: number): string =>
  status === 409
    ? "You already have a view with this name. Pick another name."
    : status === 403 || status === 401
      ? "You can’t save views in this project."
      : "The view couldn’t be saved just now. Try again.";

export async function saveLogsView(project: unknown, name: unknown, query: unknown, shared: unknown): Promise<ViewActionResult> {
  if (!isProjectSlug(project)) return { ok: false, error: said(404) };
  const n = typeof name === "string" ? name.trim().slice(0, VIEW_NAME_MAX) : "";
  if (!n) return { ok: false, error: "Give the view a name." };
  // The state is parsed and written again, so only what the page understands is kept.
  const raw = typeof query === "string" ? query.slice(0, 8192) : "";
  const sp = new URLSearchParams(raw);
  const q = parseLogsQuery(Object.fromEntries([...sp.keys()].map((k) => [k, sp.getAll(k)])));
  return withActionSession(async (s) => {
    try {
      await s.call((o) => identity().createSavedView(project, { name: n, surface: "logs", filter: { query: viewQuery(q) }, shared: shared === true }, o));
      revalidatePath(logsHref(project));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: said(err.status) };
    }
  });
}

export async function deleteLogsView(project: unknown, id: unknown): Promise<ViewActionResult> {
  if (!isProjectSlug(project) || typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: "The view couldn’t be deleted." };
  return withActionSession(async (s) => {
    try {
      await s.call((o) => identity().deleteSavedView(project, id, o));
      revalidatePath(logsHref(project));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: err.status === 403 ? "Only its creator can delete this view." : "The view couldn’t be deleted just now." };
    }
  });
}
