"use server";

// Saves the Apps page's layout with the user's account (`PATCH /users/me`
// `{preferences: {apps_layout}}`) and renders the page again in it. A Server Action is a public
// POST endpoint, so the input is reduced to a known layout first.
import { revalidatePath } from "next/cache";
import { type AppsLayout, parseLayout } from "@/lib/apps";
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

export async function saveAppsLayout(layout: AppsLayout): Promise<{ ok: boolean }> {
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().updateMe({ preferences: { apps_layout: parseLayout(layout) } }, o));
      revalidatePath("/project/[project]/apps", "page");
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false };
    }
  });
}
