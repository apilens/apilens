"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { deleteDependenciesView, saveDependenciesView, updateDependenciesView } from "@/app/project/[project]/dependencies/actions";
import { type DependenciesQuery, closeDrawer, dependenciesHref } from "@/lib/dependencies";
import { dependencyStateQuery, dependencyViewQuery, dependencyViewState } from "@/lib/dependency-views";
import { withView } from "@/lib/explore-views";
import type { SavedView } from "@/lib/identity";
import { SaveView, ViewTitle, type ViewSurface } from "../explore/views-menu";

/** Dependencies' views: surface "dependencies", the Dependencies URL's state. */
function dependenciesSurface(project: string, q: DependenciesQuery, defaultEnv: string): ViewSurface {
  const here = dependencyStateQuery(q);
  return {
    title: "Dependencies",
    query: here,
    same: (v) => dependencyViewQuery(typeof v.filter?.query === "string" ? v.filter.query : "", defaultEnv) === here,
    href: (v) => withView(dependenciesHref(project, dependencyViewState(v, defaultEnv)), v.id),
    base: dependenciesHref(project, { ...dependencyViewState({ filter: {} }, defaultEnv), env: q.env }),
    here: dependenciesHref(project, closeDrawer(q)),
    save: (name, query, shared) => saveDependenciesView(project, name, query, shared),
    update: (id, name, query, shared) => updateDependenciesView(project, id, name, query, shared),
    remove: (id) => deleteDependenciesView(project, id),
  };
}

/**
 * Dependencies' title as Explore's saved-views select (views-menu): "Dependencies", or the open
 * view's name with a dot once the page moves away from it. `current` is the open view's id (`?view=`).
 */
export function DependenciesViewTitle({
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
  query: DependenciesQuery;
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
      surface={dependenciesSurface(project, q, defaultEnv)}
      views={views}
      userId={userId}
      admin={admin}
      current={current || null}
      onCurrent={(id) => {
        if (!id) router.push(dependenciesHref(project, q), { scroll: false });
      }}
      onSaveNew={onSaveNew}
    />
  );
}

/** Save view in the title row's actions; the new view opens (its id in the URL). */
export function DependenciesSaveView({
  project,
  query: q,
  defaultEnv,
  open,
  onOpen,
}: {
  project: string;
  query: DependenciesQuery;
  defaultEnv: string;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const router = useRouter();
  const [, start] = useTransition();
  return (
    <SaveView
      surface={dependenciesSurface(project, q, defaultEnv)}
      open={open}
      onOpen={onOpen}
      onSaved={(id) => {
        onOpen(false);
        start(() => router.replace(withView(dependenciesHref(project, q), id), { scroll: false }));
      }}
    />
  );
}
