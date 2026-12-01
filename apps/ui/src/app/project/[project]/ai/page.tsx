import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { CallDrawer } from "@/components/ai/ai-calls";
import { type AiData, AiView } from "@/components/ai/ai-view";
import { AiMenu } from "@/components/ai/menu";
import { AppShell } from "@/components/app-shell";
import { type AiQuery, aiHref, parseAiQuery } from "@/lib/ai-view";
import { getContext, getSession } from "@/lib/auth/server";
import { CONSUMER_RANGES, DEFAULT_RANGE } from "@/lib/consumers";
import { type CallOptions, identity, isApiError } from "@/lib/identity";
import { type SearchParams, pageOffset, parsePage } from "@/lib/pagination";
import { findProject } from "@/lib/scope";
import { withScopeDefaults } from "@/lib/scope-defaults";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: "AI" };

/** One read as the signed-in user: the answer, `null` when the API could not answer, `404` when it says not found. */
async function read<T>(next: string, fn: (o: CallOptions & { accessToken: string }) => Promise<T>): Promise<T | null | 404> {
  const session = await getSession();
  try {
    return await session.call(fn);
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return err.code === "not_found" ? 404 : null;
    throw err;
  }
}

const answer = <T,>(v: T | null | 404): T | null => (v === null || v === 404 ? null : v);

/** The open tab's reads: the overview, a page of calls (and the open call), or the models. */
async function load(project: string, q: AiQuery, params: SearchParams, next: string): Promise<AiData> {
  const api = identity();
  const scope = { range: q.range, ...(q.env ? { env: q.env } : {}), ...(q.app ? { app: q.app } : {}), ...(q.from && q.to ? { from: q.from, to: q.to } : {}) };
  if (q.tab === "models") return { tab: "models", models: answer(await read(next, (o) => api.aiModels(project, scope, o))) };
  if (q.tab === "overview") return { tab: "overview", overview: answer(await read(next, (o) => api.aiOverview(project, scope, o))) };
  const page = parsePage(params);
  const filters = {
    ...(q.method ? { method: q.method } : {}),
    ...(q.path ? { path: q.path } : {}),
    ...(q.consumer ? { consumer: q.consumer } : {}),
    ...(q.provider ? { provider: q.provider } : {}),
    ...(q.model ? { model: q.model } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.attribution ? { attribution: q.attribution } : {}),
    ...(q.estimated ? { estimated: true } : {}),
  };
  const [calls, call] = await Promise.all([
    read(next, (o) => api.aiCalls(project, { ...scope, ...filters, limit: page.per, offset: Math.min(pageOffset(page), 10_000) }, o)),
    q.call ? read(next, (o) => api.aiCall(project, q.call, o)) : Promise.resolve(null),
  ]);
  const drawer: CallDrawer | null = !q.call ? null : call === 404 ? { kind: "missing" } : call === null ? { kind: "error" } : { kind: "ok", detail: call };
  return { tab: "calls", calls: answer(calls), drawer };
}

// The AI view (ADR 0011, P5): what the project's LLM calls cost (Overview), the calls one by one
// with each call's drawer (Calls) and each model (Models). The sidebar offers it once the project
// has a call (useAiPresence).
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
