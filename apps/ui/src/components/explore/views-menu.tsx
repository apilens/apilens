"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useId, useRef, useState, useTransition } from "react";
import { saveExploreView, updateExploreView } from "@/app/project/[project]/explore/actions";
import { type ExploreQuery, exploreUrl } from "@/lib/explore-query";
import { VIEW_NAME_MAX, sameView, viewGroups, viewHref, viewQuery } from "@/lib/explore-views";
import type { SavedView } from "@/lib/identity";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { Tip } from "./tip";

/** The page's title: its own name, or the saved view it is on. */
export const TITLE = "API requests";

/**
 * Explore's title as the saved-views select (Figma 5.1 Final · Explore, Popover/Explore/Views):
 * "API requests" on a fresh visit, the view's name once one is open (`current`, from `?view=`),
 * with an amber dot when the page has moved away from it. The menu finds a view, lists the user's
 * own then the project's shared ones (picking the open one again leaves it), saves changes to the
 * open view, or opens Save view's form (`onSaveNew`). `views` is null when they could not be read.
 */
export function ViewTitle({
  project,
  query,
  views,
  userId,
  current,
  onCurrent,
  onSaveNew,
}: {
  project: string;
  query: ExploreQuery;
  views: readonly SavedView[] | null;
  userId: string;
  current: string | null;
  onCurrent: (id: string | null) => void;
  onSaveNew: () => void;
}) {
  const router = useRouter();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [find, setFind] = useState("");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const list = views ?? [];
  const active = current ? (list.find((v) => v.id === current) ?? null) : null;
  const edited = active !== null && !sameView(active, query);
  const groups = viewGroups(list, userId, find);

  const pick = (v: SavedView) => {
    setMenu(false);
    if (active?.id === v.id) {
      onCurrent(null);
      router.push(exploreUrl(project, {}), { scroll: false });
      return;
    }
    onCurrent(v.id);
    router.push(viewHref(project, v), { scroll: false });
  };
  const saveChanges = () => {
    if (!active) return;
    start(async () => {
      const r = await updateExploreView(project, active.id, active.name, viewQuery(query), active.shared);
      if (!r.ok) return setError(r.error);
      setError("");
      setMenu(false);
      router.refresh();
    });
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="exr-viewtitle"
        aria-haspopup="menu"
        aria-expanded={menu}
        aria-label={active ? `View: ${active.name}${edited ? ", unsaved changes" : ""}. Saved views` : `${TITLE}. Saved views`}
        onClick={() => {
          setError("");
          setMenu((o) => !o);
        }}
      >
        <span className="exr-viewtitle__name">{active ? active.name : TITLE}</span>
        {edited ? <span className="exr-viewtitle__edited" aria-hidden="true" /> : null}
        <Icon name="chevronDown" />
      </button>
      <PopMenu open={menu} onClose={() => setMenu(false)} triggerRef={trigger} label="Saved views" width={300} className="exv" id={`${id}-menu`}>
        <label className="ah-search exv-find">
          <Icon name="explore" />
          <input type="search" aria-label="Find a view" placeholder="Find a view…" value={find} autoComplete="off" onChange={(e) => setFind(e.target.value)} />
        </label>
        {views === null ? <p className="exv-note">The saved views couldn’t be loaded.</p> : null}
        {views !== null && list.length === 0 ? <p className="exv-note">No saved views yet.</p> : null}
        {views !== null && list.length > 0 && groups.mine.length + groups.shared.length === 0 ? <p className="exv-note">No views match.</p> : null}
        {groups.mine.length ? (
          <>
            <p className="exv-label">Your views</p>
            {groups.mine.map((v) => (
              <ViewItem key={v.id} view={v} icon="bookmark" on={active?.id === v.id} onPick={pick} />
            ))}
          </>
        ) : null}
        {groups.shared.length ? (
          <>
            <p className="exv-label">Shared with the project</p>
            {groups.shared.map((v) => (
              <ViewItem key={v.id} view={v} icon="users" on={active?.id === v.id} onPick={pick} />
            ))}
          </>
        ) : null}
        <hr />
        {edited && active?.created_by === userId ? (
          <button type="button" role="menuitem" className="cp-sitem exv-item" disabled={pending} onClick={saveChanges}>
            <Icon name="check" />
            <span className="exv-item__name">{pending ? "Saving…" : `Save changes to "${active.name}"`}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="menuitem"
          className="cp-sitem exv-item"
          onClick={() => {
            setMenu(false);
            onSaveNew();
          }}
        >
          <Icon name="bookmark" />
          <span className="exv-item__name">Save as new view…</span>
        </button>
        {error ? (
          <p className="exv-err" role="alert">
            {error}
          </p>
        ) : null}
      </PopMenu>
    </>
  );
}

function ViewItem({ view: v, icon, on, onPick }: { view: SavedView; icon: "bookmark" | "users"; on: boolean; onPick: (v: SavedView) => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={on} className="cp-sitem exv-item" title={on ? "Leave this view" : undefined} onClick={() => onPick(v)}>
      <Icon name={icon} />
      <span className="exv-item__name">{v.name}</span>
      {on ? <Icon name="check" /> : null}
    </button>
  );
}

/** Save view in the title row's actions: a form for the page as a new view (name, shared). */
export function SaveView({ project, query, open, onOpen, onSaved }: { project: string; query: ExploreQuery; open: boolean; onOpen: (open: boolean) => void; onSaved: (id: string) => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Tip label="Save the page as a view">
        <button ref={trigger} type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" aria-haspopup="dialog" aria-expanded={open} onClick={() => onOpen(!open)}>
          <Icon name="bookmark" />
          Save view
        </button>
      </Tip>
      <PopMenu open={open} onClose={() => onOpen(false)} triggerRef={trigger} label="Save view" role="dialog" width={300} className="exv" id={`${id}-save`} align="end">
        <SaveForm project={project} query={query} onSaved={onSaved} />
      </PopMenu>
    </>
  );
}

/** Save the page as a new view: its name and whether the project sees it. */
function SaveForm({ project, query, onSaved }: { project: string; query: ExploreQuery; onSaved: (id: string) => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    start(async () => {
      const r = await saveExploreView(project, name, viewQuery(query), shared);
      if (!r.ok) return setError(r.error);
      setError("");
      onSaved(r.id);
    });
  };
  return (
    <form className="exv-form" onSubmit={submit}>
      <label className="exv-form__label" htmlFor={`${id}-name`}>
        Name
      </label>
      <input
        id={`${id}-name`}
        className="ah-field"
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={VIEW_NAME_MAX}
        placeholder="Failed checkout calls"
        autoComplete="off"
        // biome-ignore lint/a11y/noAutofocus: the dialog opens for this one field
        autoFocus
        required
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-err` : undefined}
      />
      <label className="exv-form__check">
        <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
        Share with the project
      </label>
      {error ? (
        <p className="exv-err" id={`${id}-err`} role="alert">
          {error}
        </p>
      ) : null}
      <button type="submit" className="ah-btn ah-btn--primary ah-btn--sm ex-tbtn exv-form__save" disabled={pending || !name.trim()}>
        {pending ? "Saving…" : "Save view"}
      </button>
    </form>
  );
}
