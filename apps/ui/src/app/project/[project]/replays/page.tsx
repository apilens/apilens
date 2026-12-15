import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { ReplaysView } from "@/components/rum/replays";
import { SectionMenu } from "@/components/shell/section-menu";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { type SearchParams, clampPage, pageOffset, parsePage } from "@/lib/pagination";
import { parseReplaysQuery, replaysHref, replaysSearchParams } from "@/lib/replays";
import { projectHref } from "@/lib/routes";
import { findProject, released } from "@/lib/scope";
import { rumMenu } from "@/lib/section-menus";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Session replay" };

// Session replay (ADR 0020): the recorded browser sessions, a page at a time, the latest first
// unless the URL's `sort` says otherwise. A page of Real users: its sidebar item stays on and its
// menu lists the section's pages. Released by the install (sections.rum); until then a Coming
// soon note.

/** The offset the API pages to: past it the list cannot be read. */
const MAX_OFFSET = 10_000;
export default async function ReplaysPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const sp = await searchParams;
  const q = parseReplaysQuery(sp);
  const page = parsePage(sp);
  const next = replaysHref(project, q);
  const context = await getContext(next);
  if (!released(context, "rum")) {
    return <ComingSoonPage project={project} view="rum" title="Session replay" blurb="Watch what a person did in your browser app around a failed API call: a recording of the page next to the session’s calls and errors." />;
  }
  const found = findProject(context, project);
  if (!found) notFound();
  const load = (at: number) =>
    read(next, (o) =>
      identity().rumReplays(project, { range: q.range, ...(q.env ? { env: q.env } : {}), ...replaysSearchParams(q), sort: q.sort, limit: page.per, offset: Math.min(pageOffset({ page: at, per: page.per }), MAX_OFFSET) }, o),
    );
  let replays = await load(page.page);
  // A page past the last one (the list shrank, or a hand-edited URL): show the last one instead.
  if (replays !== 404 && replays !== null && replays.replays.length === 0 && replays.total > 0) replays = await load(clampPage(page.page, replays.total, page.per));
  return (
    <AppShell context={context} project={project} view="rum" menu={<SectionMenu {...rumMenu(project)} />} trail={[{ label: "Real users", href: projectHref(project, "rum") }, { label: "Session replay" }]}>
      <ReplaysView project={project} query={q} params={sp} replays={replays === 404 ? null : replays} environments={found.project.environments ?? []} />
    </AppShell>
  );
}
