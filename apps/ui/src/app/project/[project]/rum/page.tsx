import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { RumOverviewBody, RumOverviewHead } from "@/components/rum/overview";
import { SectionMenu } from "@/components/shell/section-menu";
import { LoadingState } from "@/components/states";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { type RumQuery, parseRumQuery, rumHref } from "@/lib/rum";
import { findProject, released } from "@/lib/scope";
import { rumMenu } from "@/lib/section-menus";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Real users" };

// Real users (ADR 0019), the section's landing page: how the browser app did for the people using
// it over the URL's range and environment. Its menu lists the section's pages (this overview and
// Session replay). Released by the install (sections.rum); until then a Coming soon note. The head
// renders at once and the numbers stream in under it.
export default async function RumPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseRumQuery(await searchParams);
  const next = rumHref(project, q);
  const context = await getContext(next);
  if (!released(context, "rum")) {
    return <ComingSoonPage project={project} view="rum" title="Real users" blurb="How your browser app does for the people using it: page views, Core Web Vitals, JavaScript errors and the API calls each page made." />;
  }
  const found = findProject(context, project);
  if (!found) notFound();
  return (
    <AppShell context={context} project={project} view="rum" menu={<SectionMenu {...rumMenu(project)} />}>
      <div className="page st">
        <RumOverviewHead project={project} query={q} environments={found.project.environments ?? []} />
        <Suspense key={next} fallback={<div className="st-body"><LoadingState label="Loading real users…" variant="dashboard" /></div>}>
          <Overview project={project} query={q} next={next} />
        </Suspense>
      </div>
    </AppShell>
  );
}

/** The overview's read and numbers, inside the page's Suspense boundary. */
async function Overview({ project, query: q, next }: { project: string; query: RumQuery; next: string }) {
  const overview = await read(next, (o) => identity().rumOverview(project, { range: q.range, ...(q.env ? { env: q.env } : {}) }, o));
  return <RumOverviewBody project={project} query={q} overview={overview === 404 ? null : overview} />;
}
