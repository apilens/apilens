import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AiOverviewView } from "@/components/ai/ai-overview";
import { AiMenu } from "@/components/ai/menu";
import { AppShell } from "@/components/app-shell";
import { aiHref, parseAiQuery } from "@/lib/ai-view";
import { getContext, getSession } from "@/lib/auth/server";
import { CONSUMER_RANGES, DEFAULT_RANGE } from "@/lib/consumers";
import { type AiOverview, identity, isApiError } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { findProject } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: "AI" };

/** The overview as the signed-in user, or null when the API could not answer. */
async function loadOverview(project: string, q: ReturnType<typeof parseAiQuery>, next: string): Promise<AiOverview | null> {
  const session = await getSession();
  try {
    return await session.call((o) =>
      identity().aiOverview(
        project,
        { range: q.range, ...(q.env ? { env: q.env } : {}), ...(q.app ? { app: q.app } : {}), ...(q.from && q.to ? { from: q.from, to: q.to } : {}) },
        o,
      ),
    );
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return null;
    throw err;
  }
}

// The AI view (ADR 0011, P5): what the project's LLM calls cost, and the models, endpoints and
// users that spent it. The sidebar offers it once the project has a call (useAiPresence).
export default async function AiPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const raw = await searchParams;
  const next = aiHref(project, parseAiQuery(raw));
  const context = await getContext(next);
  const found = findProject(context, project);
  if (!found) notFound();
  const { params: sp } = await withScopeDefaults(raw, {
    environments: found.project.environments ?? [],
    firstAt: async () => {
      try {
        const s = await (await getSession()).call((o) => identity().ingestStatus(project, o));
        return s?.first_at ?? null;
      } catch (err) {
        if (isSessionExpired(err)) redirectToRefresh(next);
        if (isApiError(err)) return null;
        throw err;
      }
    },
    ranges: CONSUMER_RANGES,
    fallbackRange: DEFAULT_RANGE,
  });
  const q = parseAiQuery(sp);
  const overview = await loadOverview(project, q, next);
  return (
    <AppShell context={context} project={project} view="ai" menu={<AiMenu project={project} query={q} environments={found.project.environments ?? []} />}>
      <AiOverviewView project={project} query={q} overview={overview} />
    </AppShell>
  );
}
