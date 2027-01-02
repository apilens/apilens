"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { deleteTracesView, saveTracesView, updateTracesView } from "@/app/project/[project]/traces/actions";
import { withView } from "@/lib/explore-views";
import type { SavedView } from "@/lib/identity";
import { traceStateQuery, traceViewQuery, traceViewState } from "@/lib/trace-views";
import { type TracesQuery, tracesHref } from "@/lib/traces";
import { SaveView, ViewTitle, type ViewSurface } from "../explore/views-menu";

/** Traces' views: surface "traces", the Traces URL's state. */
function tracesSurface(project: string, q: TracesQuery, defaultEnv: string): ViewSurface {
  const here = traceStateQuery(q);
  return {
    title: "Traces",
    query: here,
    same: (v) => traceViewQuery(typeof v.filter?.query === "string" ? v.filter.query : "", defaultEnv) === here,
    href: (v) => withView(tracesHref(project, traceViewState(v, defaultEnv)), v.id),
    base: tracesHref(project, { ...traceViewState({ filter: {} }, defaultEnv), env: q.env }),
    here: tracesHref(project, q),
    save: (name, query, shared) => saveTracesView(project, name, query, shared),
    update: (id, name, query, shared) => updateTracesView(project, id, name, query, shared),
    remove: (id) => deleteTracesView(project, id),
  };
}

/**
 * Traces' title as Explore's saved-views select (views-menu): "Traces", or the open view's name with
 * a dot once the page moves away from it. `current` is the open view's id (`?view=`).
 */
export function TracesViewTitle({
  project,
  query: q,
  defaultEnv,
  views,
  userId,
  admin,
  current,
  onSaveNew,
}: {
  project: string;
  query: TracesQuery;
  defaultEnv: string;
  views: SavedView[] | null;
  userId: string;
  admin: boolean;
  current: string;
  onSaveNew: () => void;
}) {
  const router = useRouter();
  return (
    <ViewTitle
      surface={tracesSurface(project, q, defaultEnv)}
      views={views}
      userId={userId}
      admin={admin}
      current={current || null}
      onCurrent={(id) => {
        if (!id) router.push(tracesHref(project, q), { scroll: false });
      }}
      onSaveNew={onSaveNew}
    />
  );
}

/** Save view in the title row's actions; the new view opens (its id in the URL). */
export function TracesSaveView({ project, query: q, defaultEnv, open, onOpen }: { project: string; query: TracesQuery; defaultEnv: string; open: boolean; onOpen: (open: boolean) => void }) {
  const router = useRouter();
  const [, start] = useTransition();
  return (
    <SaveView
      surface={tracesSurface(project, q, defaultEnv)}
      open={open}
      onOpen={onOpen}
      onSaved={(id) => {
        onOpen(false);
        start(() => router.replace(withView(tracesHref(project, q), id), { scroll: false }));
      }}
    />
  );
}
