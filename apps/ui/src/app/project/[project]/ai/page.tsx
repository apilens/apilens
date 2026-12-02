import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { type AiData, AiView } from "@/components/ai/ai-view";
import { AiMenu } from "@/components/ai/menu";
import { AppShell } from "@/components/app-shell";
import { type AiQuery, MAX_CALL_OFFSET, aiHref, callsParams, drawerOf, parseAiQuery, sessionsParams } from "@/lib/ai-view";
import { getContext } from "@/lib/auth/server";
import { CONSUMER_RANGES, DEFAULT_RANGE } from "@/lib/consumers";
import { identity } from "@/lib/identity";
import { type SearchParams, parsePage } from "@/lib/pagination";
import { findProject } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { read, readPage } from "@/lib/server-read";

export const metadata: Metadata = { title: "AI" };

const answer = <T,>(v: T | null | 404): T | null => (v === null || v === 404 ? null : v);

/** The open tab's reads: the overview, a page of calls (and the open call), or the models. */
async function load(project: string, q: AiQuery, params: SearchParams, next: string): Promise<AiData> {
  const api = identity();
  const scope = { range: q.range, ...(q.env ? { env: q.env } : {}), ...(q.app ? { app: q.app } : {}), ...(q.from && q.to ? { from: q.from, to: q.to } : {}) };
  if (q.tab === "tools") return { tab: "tools", tools: answer(await read(next, (o) => api.aiToolsAgents(project, scope, o))) };
  if (q.tab === "models") return { tab: "models", models: answer(await read(next, (o) => api.aiModels(project, scope, o))) };
  if (q.tab === "sessions" && q.session) {
    const [session, call] = await Promise.all([
      read(next, (o) => api.aiSession(project, q.session, { ...(q.env ? { env: q.env } : {}), ...(q.app ? { app: q.app } : {}) }, o)),
      q.call ? read(next, (o) => api.aiCall(project, q.call, o)) : Promise.resolve(null),
    ]);
    return { tab: "session", session: session === 404 ? 404 : session, drawer: drawerOf(q.call, call) };
  }
  if (q.tab === "sessions") {
    const page = parsePage(params);
    const list = await readPage(
      page,
      MAX_CALL_OFFSET,
      (offset) => read(next, (o) => api.aiSessions(project, { ...scope, ...sessionsParams(q), limit: page.per, offset }, o)),
      (l) => ({ rows: l.sessions.length, total: l.total }),
    );
    return { tab: "sessions", list: answer(list) };
  }
  if (q.tab === "overview") return { tab: "overview", overview: answer(await read(next, (o) => api.aiOverview(project, scope, o))) };
  const page = parsePage(params);
  const [calls, call] = await Promise.all([
    readPage(
      page,
      MAX_CALL_OFFSET,
      (offset) => read(next, (o) => api.aiCalls(project, { ...scope, ...callsParams(q), limit: page.per, offset }, o)),
      (l) => ({ rows: l.calls.length, total: l.total }),
    ),
    q.call ? read(next, (o) => api.aiCall(project, q.call, o)) : Promise.resolve(null),
  ]);
  return { tab: "calls", calls: answer(calls), drawer: drawerOf(q.call, call) };
}

// The AI view (ADR 0011, P5): what the project's LLM calls cost (Overview), the calls one by one
// with each call's drawer (Calls), each model (Models) and the agents and tools frameworks
// reported (Tools & agents). The sidebar offers it once the project has a call (useAiPresence).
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
      const s = await read(next, (o) => identity().ingestStatus(project, o));
      return s === null || s === 404 ? null : s.first_at;
    },
    ranges: CONSUMER_RANGES,
    fallbackRange: DEFAULT_RANGE,
  });
  const q = parseAiQuery(sp);
  const data = await load(project, q, sp, next);
  return (
    <AppShell context={context} project={project} view="ai" menu={<AiMenu project={project} query={q} environments={found.project.environments ?? []} />}>
      <AiView project={project} query={q} params={sp} data={data} />
    </AppShell>
  );
}
