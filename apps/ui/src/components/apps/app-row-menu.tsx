"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { archiveApp, keepApp, restoreApp } from "@/app/project/[project]/apps/actions";
import { removeApp } from "@/app/project/[project]/settings/apps-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { type RowAction, RowMenu } from "@/components/row-menu";
import { useCan } from "@/lib/permissions";
import { removeExplainer } from "@/lib/settings-apps";

/**
 * An app row's ⋯ menu (Figma A3) for holders of `capture.manage`: Keep this app (a new app an SDK
 * created), Archive, Delete (confirmed; not on the project's default app). Everyone else gets no
 * menu. A failure shows under the table as a sentence.
 */
export function AppRowMenu({ project, id, slug, isNew, isDefault }: { project: string; id: string; slug: string; isNew: boolean; isDefault: boolean }) {
  const router = useRouter();
  const manage = useCan("capture.manage").allowed;
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  if (!manage) return null;

  const act = (call: () => Promise<{ ok: true } | { ok: false; error: string }>) =>
    start(async () => {
      const res = await call();
      if (res.ok) {
        setError(null);
        setRemoving(false);
        router.refresh();
      } else setError(res.error);
    });

  const actions: RowAction[] = [
    ...(isNew ? [{ label: "Keep this app", onSelect: () => act(() => keepApp(project, id)) }] : []),
    ...(isDefault
      ? []
      : [
          { label: "Archive", onSelect: () => act(() => archiveApp(project, id)) },
          { label: "Delete…", danger: true, onSelect: () => setRemoving(true) },
        ]),
  ];
  if (actions.length === 0) return null;
  return (
    <>
      <RowMenu label={`Actions for ${slug}`} actions={actions} disabled={pending} className="ap-more" />
      {error && !removing ? (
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
        onConfirm={() => act(() => removeApp(project, id))}
        onCancel={() => {
          setRemoving(false);
          setError(null);
        }}
      >
        {removeExplainer({ slug })}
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
