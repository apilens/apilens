import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ReplayView } from "@/components/rum/replay-view";
import { ErrorState } from "@/components/states";
import { getContext } from "@/lib/auth/server";
import { identity } from "@/lib/identity";
import { isSessionId, replayHref, replaysHref } from "@/lib/replays";
import { findProject, released } from "@/lib/scope";
import { read } from "@/lib/server-read";

export const metadata: Metadata = { title: "Session replay" };

// One session replay (ADR 0020): the recording of a browser session next to the session's page
// views, API calls and errors. Reached from the Session replay list.
export default async function ReplayPage({ params }: { params: Promise<{ project: string; session: string }> }) {
  const { project, session } = await params;
  if (!isSessionId(session)) notFound();
  const next = replayHref(project, session);
  const context = await getContext(next);
  if (!released(context, "rum") || !findProject(context, project)) notFound();
  const detail = await read(next, (o) => identity().rumReplay(project, session.toLowerCase(), o));
  if (detail === 404) notFound();
  return (
    <AppShell context={context} project={project} view="replays" trail={[{ label: "Session replay", href: replaysHref(project) }, { label: session.slice(0, 8), mono: true }]}>
      {detail === null ? (
        <div className="page">
          <ErrorState text="The recording couldn’t be loaded just now." href={next} />
        </div>
      ) : (
        <ReplayView project={project} detail={detail} />
      )}
    </AppShell>
  );
}
