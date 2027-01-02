import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { TracePage } from "@/components/trace/trace-page";
import { getProjectContext, getSession } from "@/lib/auth/server";
import { type TraceSummary, isApiError } from "@/lib/identity";
import { projectHref } from "@/lib/routes";
import { findProject } from "@/lib/scope";
import { isSessionExpired } from "@/lib/server-session";
import { type TraceAsk, isTraceId, parseTraceLink } from "@/lib/trace";
import { isMissing, logTraceFailure, readSummary } from "@/lib/trace-read";

export const metadata: Metadata = { title: "Trace" };

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * The summary, or why there is none. An ended session gives undefined: nothing can redirect once
 * the page is streaming, so the browser asks the route handler, which renews it or leads to sign-in.
 */
async function answer(read: Promise<TraceSummary>): Promise<TraceAsk<TraceSummary>> {
  try {
    return await read;
  } catch (err) {
    if (isSessionExpired(err)) return undefined;
    if (!isApiError(err)) throw err;
    logTraceFailure("trace/summary", err);
    return isMissing(err) ? "missing" : null;
  }
}

// One trace: what it is, and where its time went. The page is sent at once with loading rows; its
// summary begins here and streams when it is done. The browser asks for the spans itself, because
// they can be several megabytes.
export default async function TraceRoute({ params, searchParams }: { params: Promise<{ project: string; traceId: string }>; searchParams: Promise<SearchParams> }) {
  const { project, traceId } = await params;
  if (!isTraceId(traceId)) notFound();
  // The address with its query, so a refreshed session keeps `start` and `span`.
  const context = await getProjectContext(project);
  if (!findProject(context, project)) notFound();
  const { start } = parseTraceLink(await searchParams);
  const session = await getSession();
  const summary = answer(readSummary(session, project, traceId, start));
  return (
    <AppShell context={context} project={project} view="traces" trail={[{ label: "Traces", href: projectHref(project, "traces") }, { label: traceId, mono: true }]}>
      <TracePage key={traceId} project={project} traceId={traceId} first={{ id: crypto.randomUUID(), start, summary }} />
    </AppShell>
  );
}
