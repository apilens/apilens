import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { Icon } from "@/components/icons";
import { PageHeader } from "@/components/page-header";
import { StateBox } from "@/components/states";
import "@/components/traces/traces.css";
import { getProjectContext } from "@/lib/auth/server";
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
  const context = await getProjectContext(project);
  if (!findProject(context, project)) notFound();
  return (
    <AppShell context={context} project={project} view="traces" trail={[{ label: "Traces", href: projectHref(project, "traces") }, { label: traceId, mono: true }]}>
      <div className="page">
        {/* The id is long and mono, like the trail: the title names the page, the id sits under it. */}
        <PageHeader title="Trace" lead={<code className="trx-id">{traceId}</code>} />
        <StateBox
          icon={<Icon name="explore" />}
          title="This page doesn’t show the trace’s spans yet"
          text="Its duration, status and spans are in the Traces list."
          action={
            <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={projectHref(project, "traces")}>
              Back to traces
            </Link>
          }
        />
      </div>
    </AppShell>
  );
}
