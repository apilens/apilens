import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ReplayView } from "@/components/rum/replay-view";
import { SectionMenu } from "@/components/shell/section-menu";
import { ErrorState } from "@/components/states";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import { isSessionId, parseReplayStart, parseReplayTab, replayHref, replaysHref } from "@/lib/replays";
import { projectHref } from "@/lib/routes";
import { findProject, released } from "@/lib/scope";
import { rumMenu } from "@/lib/section-menus";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Session replay" };

// One session replay (ADR 0020): the recording of a browser session next to the session's page
// views, API calls and errors. Reached from the Session replay list; `?t=` (milliseconds from the
// start) opens it at a moment, which is how a search match is opened (ADR 0024); `?tab=` is the tab
// beside the player.
export default async function ReplayPage({ params, searchParams }: { params: Promise<{ project: string; session: string }>; searchParams: Promise<SearchParams> }) {
  const { project, session } = await params;
  if (!isSessionId(session)) notFound();
  const query = await searchParams;
  const startMs = parseReplayStart(query.t);
  const next = replayHref(project, session, startMs);
  const context = await getContext(next);
  if (!released(context, "rum") || !findProject(context, project)) notFound();
  const detail = await read(next, (o) => identity().rumReplay(project, session.toLowerCase(), o));
  if (detail === 404) notFound();
  return (
    <AppShell
      context={context}
      project={project}
      view="rum"
      menu={<SectionMenu {...rumMenu(project)} />}
      trail={[{ label: "Real users", href: projectHref(project, "rum") }, { label: "Session replay", href: replaysHref(project) }, { label: session.slice(0, 8), mono: true }]}
    >
      {detail === null ? (
        <div className="page">
          <ErrorState text="The recording couldn’t be loaded just now." href={next} />
        </div>
      ) : (
        <ReplayView project={project} detail={detail} startMs={startMs} tab={parseReplayTab(query.tab)} />
      )}
    </AppShell>
  );
}
