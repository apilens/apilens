// Project settings › Usage (#819): the project's totals over 7 or 30 days, then each app (a table,
// and one app's ingest health below it: formerly the Ingest health page, #602) and the retention
// periods (formerly the Retention page, #818), which stream in behind a skeleton.
import { Suspense } from "react";
import { AppHealth, type IngestLoad } from "@/components/project-settings/ingest-health";
import { type RetentionLoad, RetentionLoading, RetentionTable } from "@/components/project-settings/retention";
import { type UsageLoad, UsageSection } from "@/components/project-settings/usage";
import { getSession } from "@/lib/auth/server";
import { type AppHealthStatus, type AppIngestStats, type NamedApp, identity, isApiError } from "@/lib/identity";
import { INGEST_DAYS } from "@/lib/ingest-health";
import { type UsageWindow, usageWindow } from "@/lib/project-usage";
import { retentionError } from "@/lib/retention";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

interface Loaded {
  days: UsageWindow;
  usage: UsageLoad;
  apps: IngestLoad;
}

/** The apps whose SDK status the per-app table reads (drops, last seen); more show without them. */
const STATUS_APPS = 25;

/**
 * The project's usage over `?days=` (7, else 30; `off` when the install keeps no counters, 503;
 * null when the API could not answer); each app's SDK status for the table; and for the app
 * `?app=` names (else the first) its ingest-edge counters. Each part null when the API could not
 * answer.
 */
export async function load({ project, search, next }: SectionContext): Promise<Loaded> {
  const appSlug = typeof search.app === "string" ? search.app : undefined;
  const days = usageWindow(search.days);
  const session = await getSession();
  const attempt = async <T,>(fn: () => Promise<T>, off?: T): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(next);
      if (isApiError(err)) return off !== undefined && err.status === 503 ? off : null;
      throw err;
    }
  };
  const status = (app: NamedApp) => attempt<AppHealthStatus>(() => session.call((o) => identity().appHealthStatus(project, app.id, o)));
  const appHealth = async (): Promise<IngestLoad> => {
    const listed = await attempt(() => session.call((o) => identity().projectApps(project, o)));
    if (!listed) return { apps: null, app: null, stats: null, status: null, statuses: {} };
    const apps: NamedApp[] = listed.apps ?? [];
    const app = apps.find((a) => a.slug === appSlug) ?? apps[0] ?? null;
    const shown = apps.slice(0, STATUS_APPS);
    const [listedStatuses, stats, own] = await Promise.all([
      Promise.all(shown.map(status)),
      app ? attempt<AppIngestStats | "off">(() => session.call((o) => identity().appIngestStats(project, app.id, INGEST_DAYS, o)), "off") : null,
      app && !shown.includes(app) ? status(app) : null,
    ]);
    const statuses: Record<string, AppHealthStatus | null> = {};
    shown.forEach((a, i) => {
      statuses[a.id] = listedStatuses[i] ?? null;
    });
    if (app && !shown.includes(app)) statuses[app.id] = own;
    return { apps, app, stats, status: app ? (statuses[app.id] ?? null) : null, statuses };
  };
  const [usage, apps] = await Promise.all([attempt<UsageLoad>(() => session.call((o) => identity().projectUsage(project, days, o)), "off"), appHealth()]);
  return { days, usage, apps };
}

/** `GET /projects/{slug}/retention`, or the sentence for its error code. */
async function fetchRetention({ project, next }: SectionContext): Promise<RetentionLoad> {
  const session = await getSession();
  try {
    return await session.call((o) => identity().projectRetention(project, o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return { error: retentionError(err.code) };
    throw err;
  }
}

async function Retention({ ctx }: { ctx: SectionContext }) {
  return <RetentionTable data={await fetchRetention(ctx)} />;
}

export function render(loaded: Loaded, ctx: SectionContext) {
  const usage = loaded.usage;
  return (
    <UsageSection
      project={ctx.project}
      app={loaded.apps.app?.slug}
      days={loaded.days}
      usage={usage}
      apps={<AppHealth project={ctx.project} projectName={ctx.projectName} load={loaded.apps} rows={usage && usage !== "off" ? (usage.apps ?? []) : null} days={loaded.days} />}
      retention={
        <Suspense fallback={<RetentionLoading />}>
          <Retention ctx={ctx} />
        </Suspense>
      }
    />
  );
}
