"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef, useState, useTransition } from "react";
import { deleteExploreView, saveExploreView, updateExploreView } from "@/app/project/[project]/explore/actions";
import { type ExploreQuery, exploreUrl } from "@/lib/explore-query";
import { VIEW_NAME_MAX, sameView, viewGroups, viewHref, viewQuery } from "@/lib/explore-views";
import type { SavedView } from "@/lib/identity";
import { Icon } from "../icons";
import { Notice } from "../notice";
import { PopMenu } from "../pop-menu";
import { Tip } from "./tip";

/** The page's title: its own name, or the saved view it is on. */
export const TITLE = "API requests";

type Result = { ok: true; id: string } | { ok: false; error: string };

/**
 * What the saved views of one page need to know about it: its title, its state as a view keeps it,
 * how to tell a view still matches, the page of a view, and the Server Actions that store views of
 * its surface. Explore's is exploreSurface; Traffic's is in components/traffic/views.tsx.
 */
export type ViewSurface = {
  title: string;
  /** The page's state as a view keeps it (the URL's search params). */
  query: string;
  /** Whether the page still shows what `v` keeps. */
  same: (v: SavedView) => boolean;
  /** The page of `v`, on that view. */
  href: (v: SavedView) => string;
  /** The page without any filter, where leaving a view goes. */
  base: string;
  /** The page as it is, without a view (where deleting the open view leaves you). */
  here: string;
  save: (name: string, query: string, shared: boolean) => Promise<Result>;
  update: (id: string, name: string, query: string, shared: boolean) => Promise<Result>;
  remove: (id: string) => Promise<Result>;
};

/**
 * The page as the user last left it outside any view (its filters, range and columns), per page,
 * so leaving a view comes back to it rather than to an empty page. Browser storage only: it can be
 * missing or blocked, and then the page without filters stands in.
 */
const DEFAULT_KEY = (base: string) => `apilens.views.default:${base}`;
function rememberDefault(base: string, href: string) {
  try {
    // An open request is not part of the view: coming back never reopens its drawer.
    const [path, qs = ""] = href.split("?");
    const params = new URLSearchParams(qs);
    params.delete("id");
    const s = params.toString();
    localStorage.setItem(DEFAULT_KEY(base), s ? `${path}?${s}` : path);
  } catch {}
}
/** The default view as this browser last left it, or null when nothing is stored. */
export function rememberedDefault(base: string): string | null {
  try {
    const href = localStorage.getItem(DEFAULT_KEY(base));
    // Only a link to this same page counts: a stored value must not lead anywhere else.
    if (href && href.split("?")[0] === base.split("?")[0]) return href;
  } catch {}
  return null;
}
function defaultHref(base: string): string {
  return rememberedDefault(base) ?? base;
}

/** Explore's views: surface "explore", the Explore URL's state. */
export function exploreSurface(project: string, query: ExploreQuery): ViewSurface {
  return {
    title: TITLE,
    query: viewQuery(query),
    same: (v) => sameView(v, query),
    href: (v) => viewHref(project, v),
    base: exploreUrl(project, {}),
    here: exploreUrl(project, query),
    save: (name, q, shared) => saveExploreView(project, name, q, shared),
    update: (id, name, q, shared) => updateExploreView(project, id, name, q, shared),
    remove: (id) => deleteExploreView(project, id),
  };
}

/**
 * Explore's title as the saved-views select (Figma 5.1 Final · Explore, Popover/Explore/Views):
 * "API requests" on a fresh visit, the view's name once one is open (`current`, from `?view=`),
 * with an amber dot when the page has moved away from it. The menu finds a view, lists the user's
 * own then the project's shared ones (picking the open one again leaves it), saves changes to the
 * open view, or opens Save view's form (`onSaveNew`). `views` is null when they could not be read.
 * The open view's creator, and a project admin for a shared one (`admin`), get Edit view: its
 * name, who sees it, and Delete (Figma Popover/Explore/View form). Anyone else sees who can change
 * it and saves a copy instead.
 */
export function ViewTitle({
  surface,
  views,
  userId,
  current,
  admin = false,
  onCurrent,
  onSaveNew,
}: {
  surface: ViewSurface;
  views: readonly SavedView[] | null;
  userId: string;
  current: string | null;
  /** Whether the user is a project admin, who may change and delete views shared with the project. */
  admin?: boolean;
  onCurrent: (id: string | null) => void;
  onSaveNew: () => void;
}) {
  const router = useRouter();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);
  const [find, setFind] = useState("");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const list = views ?? [];
  const active = current ? (list.find((v) => v.id === current) ?? null) : null;
  const edited = active !== null && !surface.same(active);
  const mayEdit = active !== null && (active.created_by === userId || (active.shared && admin));
  const groups = viewGroups(list, userId, find);

  // Outside a view, the page as it stands is the default view to come back to.
  useEffect(() => {
    if (!current) rememberDefault(surface.base, surface.here);
  }, [current, surface.base, surface.here]);

  /** Leaves the open view for the default view, with the filters it last had. */
  const leave = () => {
    setMenu(false);
    onCurrent(null);
    router.push(defaultHref(surface.base), { scroll: false });
  };

  const pick = (v: SavedView) => {
    setMenu(false);
    if (active?.id === v.id) {
      leave();
      return;
    }
    onCurrent(v.id);
    router.push(surface.href(v), { scroll: false });
  };
  const saveChanges = () => {
    if (!active) return;
    start(async () => {
      const r = await surface.update(active.id, active.name, surface.query, active.shared);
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
        aria-label={active ? `View: ${active.name}${edited ? ", unsaved changes" : ""}. Saved views` : `${surface.title}. Saved views`}
        onClick={() => {
          setError("");
          setMenu((o) => !o);
        }}
      >
        <span className="exr-viewtitle__name">{active ? active.name : surface.title}</span>
        {edited ? <span className="exr-viewtitle__edited" aria-hidden="true" /> : null}
        <Icon name="chevronDown" />
      </button>
      {active ? (
        <Tip label={`Back to ${surface.title}`}>
          <button type="button" className="exr-viewback" aria-label={`Leave this view, back to ${surface.title}`} onClick={leave}>
            <Icon name="x" />
          </button>
        </Tip>
      ) : null}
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
              <ViewItem key={v.id} view={v} icon={v.shared ? "users" : "bookmark"} on={active?.id === v.id} onPick={pick} />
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
        {edited && mayEdit ? (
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
        {active && mayEdit ? (
          <button
            type="button"
            role="menuitem"
            className="cp-sitem exv-item"
            onClick={() => {
              setMenu(false);
              setEditing(true);
            }}
          >
            <Icon name="settings" />
            <span className="exv-item__name">Edit view…</span>
          </button>
        ) : null}
        {active && !mayEdit ? <p className="exv-note">Shared by a teammate. Only they or a project admin can change it; save a copy as a new view.</p> : null}
        {error ? (
          <p className="exv-err" role="alert">
            {error}
          </p>
        ) : null}
      </PopMenu>
      <PopMenu open={editing && active !== null} onClose={() => setEditing(false)} triggerRef={trigger} label="Edit view" role="dialog" width={300} className="exv" id={`${id}-edit`}>
        {active ? (
          <ViewForm
            key={active.id}
            surface={surface}
            view={active}
            onCancel={() => setEditing(false)}
            onDone={(gone) => {
              setEditing(false);
              if (!gone) return router.refresh();
              // The open view is gone: stay on its filters, as the page without a view.
              onCurrent(null);
              router.push(surface.here, { scroll: false });
            }}
          />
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
export function SaveView({ surface, open, onOpen, onSaved }: { surface: ViewSurface; open: boolean; onOpen: (open: boolean) => void; onSaved: (id: string) => void }) {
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
        <ViewForm surface={surface} onSaved={onSaved} onCancel={() => onOpen(false)} />
      </PopMenu>
    </>
  );
}

/**
 * Save view and Edit view (Figma Popover/Explore/View form): the view's name and who sees it, and
 * for a saved view (`view`) Delete with a confirming step. Without `view` it saves the page
 * (`surface.query`) as a new view; with one it keeps that view's filters and changes only these settings.
 * Making a shared view private warns that teammates lose it; deleting a shared one says it goes
 * for everyone. `onDone(true)` once the view is deleted.
 */
function ViewForm({
  surface,
  view,
  onSaved,
  onCancel,
  onDone,
}: {
  surface: ViewSurface;
  view?: SavedView;
  onSaved?: (id: string) => void;
  onCancel?: () => void;
  onDone?: (deleted: boolean) => void;
}) {
  const id = useId();
  const [name, setName] = useState(view?.name ?? "");
  const [shared, setShared] = useState(view?.shared ?? false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const run = (act: () => Promise<{ ok: true; id: string } | { ok: false; error: string }>, then: (id: string) => void) =>
    start(async () => {
      const r = await act();
      if (!r.ok) return setError(r.error);
      setError("");
      then(r.id);
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!view) return run(() => surface.save(name, surface.query, shared), (v) => onSaved?.(v));
    const saved = typeof view.filter?.query === "string" ? view.filter.query : "";
    run(() => surface.update(view.id, name, saved, shared), () => onDone?.(false));
  };
  const err = error ? (
    <p className="exv-err" id={`${id}-err`} role="alert">
      {error}
    </p>
  ) : null;

  if (view && confirming) {
    return (
      <div className="exv-form">
        <p className="exv-form__title">
          Delete “{view.name}”?
        </p>
        <p className="exv-form__text">{view.shared ? "It’s shared, so it goes for everyone in the project. This can’t be undone." : "This can’t be undone."}</p>
        {err}
        <div className="exv-form__actions">
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setConfirming(false)}>
            Cancel
          </button>
          <button
            type="button"
            className="ah-btn ah-btn--danger ah-btn--sm"
            disabled={pending}
            // biome-ignore lint/a11y/noAutofocus: the confirming step has one decision; focus starts on it
            autoFocus
            onClick={() => run(() => surface.remove(view.id), () => onDone?.(true))}
          >
            {pending ? "Deleting…" : "Delete view"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="exv-form" onSubmit={submit}>
      <p className="exv-form__title">{view ? "Edit view" : "Save view"}</p>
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
        // biome-ignore lint/a11y/noAutofocus: the dialog opens for this field
        autoFocus
        required
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-err` : undefined}
      />
      <fieldset className="exv-vis">
        <legend className="exv-form__label">Who can see it</legend>
        <label className="exv-vis__opt">
          <input type="radio" name={`${id}-vis`} checked={!shared} onChange={() => setShared(false)} />
          <span>
            <b>Only you</b>
            <span>It shows under Your views.</span>
          </span>
        </label>
        <label className="exv-vis__opt">
          <input type="radio" name={`${id}-vis`} checked={shared} onChange={() => setShared(true)} />
          <span>
            <b>Everyone in the project</b>
            <span>Your teammates can open it too.</span>
          </span>
        </label>
      </fieldset>
      {view?.shared && !shared ? (
        <Notice tone="warn" className="exv-form__notice">
          Teammates who open this view lose it.
        </Notice>
      ) : null}
      {err}
      <div className="exv-form__actions">
        {view ? (
          <>
            <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm exv-form__delete" onClick={() => setConfirming(true)}>
              Delete view
            </button>
            <span className="exv-form__gap" />
          </>
        ) : null}
        {onCancel ? (
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
        <button type="submit" className="ah-btn ah-btn--primary ah-btn--sm" disabled={pending || !name.trim()}>
          {pending ? "Saving…" : view ? "Save" : "Save view"}
        </button>
      </div>
    </form>
  );
}
