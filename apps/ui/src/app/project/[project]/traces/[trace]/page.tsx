import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ErrorState } from "@/components/states";
import { TraceView } from "@/components/traces/trace-view";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { findProject } from "@/lib/scope";
import { read } from "@/lib/server-read";
import { isTraceId, traceHref } from "@/lib/traces";

export const metadata: Metadata = { title: "Trace" };

// One trace (ADR 0012): the request that made it, then its spans and logs as a waterfall. Reached
// from the Traces list, a dependency's stored calls and the request drawer's "Open trace".
export default async function TracePage({ params }: { params: Promise<{ project: string; trace: string }> }) {
  const { project, trace: traceId } = await params;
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
        <TraceView project={project} trace={trace} />
      )}
    </AppShell>
  );
}
