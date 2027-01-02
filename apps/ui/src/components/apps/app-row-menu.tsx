"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { archiveApp, keepApp, mergeApp, restoreApp } from "@/app/project/[project]/apps/actions";
import { removeApp } from "@/app/project/[project]/settings/apps-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { type RowAction, RowMenu } from "@/components/row-menu";
import { useCan } from "@/lib/permissions";
import { removeExplainer } from "@/lib/settings-apps";

/**
 * An app's ⋯ menu (Figma A3) for holders of `capture.manage`: Keep this app (a new app an SDK
 * created), Merge into… (another active app, for a typo or a fork), Archive, Delete (confirmed).
 * None but Keep on the project's default app. Everyone else gets no menu. A failure shows as a
 * sentence.
 */
export function AppRowMenu({
  project,
  id,
  slug,
  isNew,
  isDefault,
  className = "ap-more",
  onGone,
  mergeTargets = [],
  suggest = null,
}: {
  project: string;
  id: string;
  slug: string;
  isNew: boolean;
  isDefault: boolean;
  /** The ⋯ button's class: the list's shows on row hover, the app page's always. */
  className?: string;
  /** Called after Archive, Merge or Delete instead of refreshing (the app page leaves for the list). */
  onGone?: () => void;
  /** The active apps it can be merged into; none hides Merge into…. */
  mergeTargets?: { id: string; slug: string }[];
  /** The app its name is probably a typo of, picked first in Merge into…. */
  suggest?: string | null;
}) {
  const router = useRouter();
  const manage = useCan("capture.manage").allowed;
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [merging, setMerging] = useState(false);
  const firstTarget = mergeTargets.find((t) => t.slug === suggest)?.id ?? mergeTargets[0]?.id ?? "";
  const [into, setInto] = useState(firstTarget);
  if (!manage) return null;

  const act = (call: () => Promise<{ ok: true } | { ok: false; error: string }>, gone = false) =>
    start(async () => {
      const res = await call();
      if (res.ok) {
        setError(null);
        setRemoving(false);
        setMerging(false);
        if (gone && onGone) onGone();
        else router.refresh();
      } else setError(res.error);
    });

  const actions: RowAction[] = [
    ...(isNew ? [{ label: "Keep this app", onSelect: () => act(() => keepApp(project, id)) }] : []),
    ...(isDefault
      ? []
      : [
          ...(mergeTargets.length
            ? [
                {
                  label: "Merge into…",
                  onSelect: () => {
                    setInto(firstTarget);
                    setMerging(true);
                  },
                },
              ]
            : []),
          { label: "Archive", onSelect: () => act(() => archiveApp(project, id), true) },
          { label: "Delete…", danger: true, onSelect: () => setRemoving(true) },
        ]),
  ];
  if (actions.length === 0) return null;
  return (
    <>
      <RowMenu label={`Actions for ${slug}`} actions={actions} disabled={pending} className={className} />
      {error && !removing && !merging ? (
        <span className="ap-error" role="alert">
          {error}
        </span>
      ) : null}
      <ConfirmDialog
        open={removing}
        title={`Delete ${slug}?`}
        actionLabel="Delete app"
        pending={pending}
        error={removing ? error : null}
        onConfirm={() => act(() => removeApp(project, id), true)}
        onCancel={() => {
          setRemoving(false);
          setError(null);
        }}
      >
        {removeExplainer({ slug })}
      </ConfirmDialog>
      <ConfirmDialog
        open={merging}
        title={`Merge ${slug} into another app?`}
        actionLabel="Merge app"
        pending={pending}
        error={merging ? error : null}
        onConfirm={() => act(() => mergeApp(project, id, into), true)}
        onCancel={() => {
          setMerging(false);
          setError(null);
        }}
      >
        <p>
          {slug} is archived and its name becomes another name for the app you pick: data sent as {slug} lands there from now on. Data already stored stays under {slug}. Restore
          undoes it.
        </p>
        <label className="ap-merge">
          <span>Merge into</span>
          <select className="ah-field" value={into} disabled={pending} onChange={(e) => setInto(e.target.value)}>
            {mergeTargets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.slug}
              </option>
            ))}
          </select>
        </label>
      </ConfirmDialog>
    </>
  );
}

/** Restore on an archived or deleted app under the list. */
export function RestoreApp({ project, id }: { project: string; id: string }) {
  const router = useRouter();
  const manage = useCan("capture.manage").allowed;
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (!manage) return null;
  return (
    <>
      <button
        type="button"
        className="cp-link ap-restore"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const res = await restoreApp(project, id);
            if (res.ok) router.refresh();
            else setError(res.error);
          })
        }
      >
        Restore
      </button>
      {error ? (
        <span className="ap-error" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
