// Project settings › Usage (#819): the project's totals, then each app's ingest health (formerly the
// Ingest health page, #602) and the retention periods (formerly the Retention page, #818), which
// stream in behind a skeleton.
import { Suspense } from "react";
import { AppHealth, type IngestLoad } from "@/components/project-settings/ingest-health";
import { type RetentionLoad, RetentionLoading, RetentionTable } from "@/components/project-settings/retention";
import { type UsageLoad, UsageSection } from "@/components/project-settings/usage";
import { getSession } from "@/lib/auth/server";
import { type AppIngestStats, type NamedApp, identity, isApiError } from "@/lib/identity";
import { INGEST_DAYS } from "@/lib/ingest-health";
import { USAGE_DAYS } from "@/lib/project-usage";
import { retentionError } from "@/lib/retention";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

interface Loaded {
  usage: UsageLoad;
  apps: IngestLoad;
}

/**
 * The project's usage over the last days (`off` when the install keeps no counters, 503; null when
 * the API could not answer), and for the app `?app=` names (else the first) its ingest-edge
 * counters and status; each part null when the API could not answer.
 */
export async function load({ project, search, next }: SectionContext): Promise<Loaded> {
  const appSlug = typeof search.app === "string" ? search.app : undefined;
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
  const appHealth = async (): Promise<IngestLoad> => {
    const listed = await attempt(() => session.call((o) => identity().projectApps(project, o)));
    if (!listed) return { apps: null, app: null, stats: null, status: null };
    const apps: NamedApp[] = listed.apps ?? [];
    const app = apps.find((a) => a.slug === appSlug) ?? apps[0] ?? null;
    if (!app) return { apps, app: null, stats: null, status: null };
    const [stats, status] = await Promise.all([
      attempt<AppIngestStats | "off">(() => session.call((o) => identity().appIngestStats(project, app.id, INGEST_DAYS, o)), "off"),
      attempt(() => session.call((o) => identity().appHealthStatus(project, app.id, o))),
    ]);
    return { apps, app, stats, status };
  };
  const [usage, apps] = await Promise.all([
    attempt<UsageLoad>(() => session.call((o) => identity().projectUsage(project, USAGE_DAYS, o)), "off"),
    appHealth(),
  ]);
  return { usage, apps };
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
  return (
    <UsageSection projectName={ctx.projectName} usage={loaded.usage}>
      <AppHealth project={ctx.project} projectName={ctx.projectName} load={loaded.apps} />
      <div className="us-retention">
        <Suspense fallback={<RetentionLoading />}>
          <Retention ctx={ctx} />
        </Suspense>
      </div>
    </UsageSection>
  );
}
