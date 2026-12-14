import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ErrorState } from "@/components/states";
import { TraceView } from "@/components/traces/trace-view";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { releasedTraceLogsHref } from "@/lib/logs";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { isTraceId, traceHref } from "@/lib/traces";

export const metadata: Metadata = { title: "Trace" };

// One trace (ADR 0012): the request that made it, then its spans and logs as a waterfall. Reached
// from the Traces list, a dependency's stored calls and the request drawer's "Open trace".
// `?span=<span id>` opens that span in the waterfall (a performance issue's evidence links here).
export default async function TracePage({ params, searchParams }: { params: Promise<{ project: string; trace: string }>; searchParams: Promise<{ span?: string | string[] }> }) {
  const { project, trace: traceId } = await params;
  const { span } = await searchParams;
  const focusSpanId = typeof span === "string" && /^[0-9a-f]{16}$/.test(span) ? span : "";
  if (!isTraceId(traceId)) notFound();
  const next = traceHref(project, traceId);
  const context = await getContext(next);
  if (!findProject(context, project)) notFound();
  const trace = await read(next, (o) => identity().trace(project, traceId, o));
  if (trace === 404) notFound();
  return (
    <AppShell context={context} project={project} view="traces">
      {trace === null ? (
        <div className="page">
          <ErrorState text="The trace couldn’t be loaded just now." href={next} />
        </div>
      ) : (
        <TraceView project={project} trace={trace} focusSpanId={focusSpanId} logsHref={releasedTraceLogsHref(released(context, "logs"), project, trace.trace_id)} />
      )}
    </AppShell>
  );
}
