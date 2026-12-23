"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState, useTransition } from "react";
import { deleteLogsView, saveLogsView } from "@/app/project/[project]/logs/actions";
import type { SavedView } from "@/lib/identity";
import { VIEW_NAME_MAX, viewHref } from "@/lib/logs";

/**
 * Saved views of the Logs page: the shared views and the user's own, each opening the page as it
 * was saved (range, environment, search, level, conditions, columns, tab). "Save this view" keeps
 * the page as it is now, privately or for everyone in the project. The creator can delete a view.
 */
export function ViewsMenu({ project, views, query, userId }: { project: string; views: readonly SavedView[] | null; query: string; userId: string }) {
  const router = useRouter();
  const id = useId();
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const save = (e: FormEvent) => {
    e.preventDefault();
    start(async () => {
      const r = await saveLogsView(project, name, query, shared);
      if (!r.ok) return setError(r.error);
      setError("");
      setName("");
      router.refresh();
    });
  };
  const remove = (viewId: string) =>
    start(async () => {
      const r = await deleteLogsView(project, viewId);
      if (!r.ok) setError(r.error);
      router.refresh();
    });
  const list = views ?? [];
  return (
    <details className="st-menu lg-views">
      <summary aria-label={`Saved views: ${list.length}`}>
        <span className="st-menu__label">Views</span>
        <span className="st-menu__value">{list.length}</span>
      </summary>
      <div className="ah-pop ah-pop--panel lg-views__pop">
        {views === null ? <p className="lg-views__note">The saved views couldn’t be loaded.</p> : null}
        {list.length ? (
          <ul className="lg-views__list">
            {list.map((v) => (
              <li key={v.id}>
                <Link href={viewHref(project, v.filter)}>{v.name}</Link>
                <span className="lg-views__who">{v.shared ? "Shared" : "Only you"}</span>
                {v.created_by === userId ? (
                  <button type="button" className="lg-views__del" onClick={() => remove(v.id)} disabled={pending} aria-label={`Delete the view ${v.name}`}>
                    Delete
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : views ? (
          <p className="lg-views__note">No saved views yet.</p>
        ) : null}
        <form className="lg-views__save" onSubmit={save}>
          <label htmlFor={`${id}-name`}>Save this view</label>
          <span className="ob-in lg-views__in">
            <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={VIEW_NAME_MAX} placeholder="Declined charges" required />
          </span>
          <label className="lg-views__check">
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> Share with the project
          </label>
          <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending || !name.trim()}>
            {pending ? "Saving…" : "Save"}
          </button>
          {error ? (
            <p className="lg-views__err" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </div>
    </details>
  );
}
