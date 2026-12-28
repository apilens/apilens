import { AppsSettings } from "@/components/project-settings/apps";
import { activeApps } from "@/lib/app-manage";
import { getSession } from "@/lib/auth/server";
import { identity, isApiError } from "@/lib/identity";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SettingsAppRow } from "@/lib/settings-apps";
import type { SectionContext } from "./types";

export interface AppsLoad {
  /** The project's active apps with what each one's SDKs reported; null when the list could not be read. */
  rows: SettingsAppRow[] | null;
  /** The server's clock, so the first render matches. */
  now: number;
}

/**
 * The project's active apps (`GET /projects/{slug}/apps`) and, per app, what its SDKs reported
 * (`GET /apps/{id}/metadata`). A failed app list is a page error; a failed report blanks that
 * row's cells only.
 */
export async function load({ project, next }: SectionContext): Promise<AppsLoad> {
  const session = await getSession();
  const attempt = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(next);
      if (isApiError(err)) return null;
      throw err;
    }
  };
  const listed = await attempt(() => session.call((o) => identity().listManagedApps(project, o)));
  const rows = listed
    ? await Promise.all(
        activeApps(listed.apps ?? []).map(async (app) => {
          const reports = await attempt(() => session.call((o) => identity().appReports(app.id, o)));
          return { app, reports: reports ? (reports.environments ?? []) : null };
        }),
      )
    : null;
  return { rows, now: Date.now() };
}

export function render({ rows, now }: AppsLoad, { project }: SectionContext) {
  return <AppsSettings project={project} initial={rows} now={now} />;
}
