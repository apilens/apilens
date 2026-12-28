import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { PageHeader } from "@/components/page-header";
import { getContext } from "@/lib/auth/server";
import { PATH_HEADER, returnPath } from "@/lib/project-redirect";
import { projectHref } from "@/lib/routes";
import { findProject } from "@/lib/scope";

export const metadata: Metadata = { title: "Trace" };

/** A W3C trace id, as the API lists it. */
const TRACE_ID = /^[0-9a-f]{32}$/;

// One trace. Only the page's frame for now: the trace itself comes with task 03-trace-page.
export default async function TracePage({ params }: { params: Promise<{ project: string; traceId: string }> }) {
  const { project, traceId } = await params;
  if (!TRACE_ID.test(traceId)) notFound();
  // The address with its query, so a refreshed session keeps `start` and `span`.
  const context = await getContext(returnPath((await headers()).get(PATH_HEADER), project));
  if (!findProject(context, project)) notFound();
  return (
    <AppShell context={context} project={project} view="traces" trail={[{ label: "Traces", href: projectHref(project, "traces") }, { label: traceId, mono: true }]}>
      <div className="page">
        <PageHeader title={traceId} />
      </div>
    </AppShell>
  );
}
