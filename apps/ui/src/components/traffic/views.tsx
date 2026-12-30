"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { deleteTrafficView, saveTrafficView, updateTrafficView } from "@/app/project/[project]/traffic/actions";
import type { SavedView } from "@/lib/identity";
import { type TrafficState, trafficHref } from "@/lib/traffic";
import { trafficStateQuery, trafficViewQuery, trafficViewState } from "@/lib/traffic-views";
import { SaveView, ViewTitle, type ViewSurface } from "../explore/views-menu";

/** Traffic's views: surface "endpoints", the Traffic URL's state. */
function trafficSurface(project: string, q: TrafficState): ViewSurface {
  const here = trafficStateQuery(q);
  return {
    title: "Traffic",
    query: here,
    same: (v) => trafficViewQuery(typeof v.filter?.query === "string" ? v.filter.query : "") === here,
    href: (v) => trafficHref(project, { ...trafficViewState(v), view: v.id }),
    base: trafficHref(project, { range: q.range, last: q.last, env: "", view: "" }),
    here: trafficHref(project, { ...q, view: "" }),
    save: (name, query, shared) => saveTrafficView(project, name, query, shared),
    update: (id, name, query, shared) => updateTrafficView(project, id, name, query, shared),
    remove: (id) => deleteTrafficView(project, id),
  };
}

/**
 * Traffic's saved views, Explore's (views-menu): the title is the views select ("Traffic", or the
 * open view's name with a dot once the page moves away from it) and Save view leads the title
 * row's actions. A view keeps the page's filters; `?view=` names the open one, and every Traffic
 * link keeps it (TrafficState.view), so Save changes appears once the filters move.
 */
export function TrafficViewTitle({ project, query: q, views, userId, admin, onSaveNew }: { project: string; query: TrafficState; views: SavedView[] | null; userId: string; admin: boolean; onSaveNew: () => void }) {
  const router = useRouter();
  const surface = trafficSurface(project, q);
  return (
    <ViewTitle
      surface={surface}
      views={views}
      userId={userId}
      admin={admin}
      current={q.view || null}
      onCurrent={(id) => {
        if (!id) router.push(trafficHref(project, { ...q, view: "" }), { scroll: false });
      }}
      onSaveNew={onSaveNew}
    />
  );
}

/** Save view in the title row's actions; the new view opens (its id in the URL). */
export function TrafficSaveView({ project, query: q, open, onOpen }: { project: string; query: TrafficState; open: boolean; onOpen: (open: boolean) => void }) {
  const router = useRouter();
  const [, start] = useTransition();
  return (
    <SaveView
      surface={trafficSurface(project, q)}
      open={open}
      onOpen={onOpen}
      onSaved={(id) => {
        onOpen(false);
        start(() => router.replace(trafficHref(project, { ...q, view: id }), { scroll: false }));
      }}
    />
  );
}
