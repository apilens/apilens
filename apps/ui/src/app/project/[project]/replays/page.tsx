import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon";
import { ReplaysView } from "@/components/rum/replays";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { parseReplaysQuery, replaysHref, replaysSearchParams } from "@/lib/replays";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Session replay" };

// Session replay (ADR 0020): the recorded browser sessions, the latest first. Released by the
// install (sections.rum); until then a Coming soon note.
export default async function ReplaysPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<SearchParams> }) {
  const { project } = await params;
  const q = parseReplaysQuery(await searchParams);
  const next = replaysHref(project, q);
  const context = await getContext(next);
  if (!released(context, "rum")) {
    return <ComingSoonPage project={project} view="replays" title="Session replay" blurb="Watch what a person did in your browser app around a failed API call: a recording of the page next to the session’s calls and errors." />;
  }
  const found = findProject(context, project);
  if (!found) notFound();
  const replays = await read(next, (o) => identity().rumReplays(project, { range: q.range, ...(q.env ? { env: q.env } : {}), ...replaysSearchParams(q) }, o));
  return (
    <AppShell context={context} project={project} view="replays">
      <ReplaysView project={project} query={q} replays={replays === 404 ? null : replays} environments={found.project.environments ?? []} />
    </AppShell>
  );
}
