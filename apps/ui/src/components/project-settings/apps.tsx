"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef, useState, useTransition } from "react";
import { removeApp, renameApp } from "@/app/project/[project]/settings/apps-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/dialog";
import { type RowAction, RowMenu } from "@/components/row-menu";
import { MAX_APP_NAME, checkAppName } from "@/lib/app-manage";
import { capturePath } from "@/lib/capture-policy";
import type { ManagedApp } from "@/lib/identity";
import { connectPath } from "@/lib/landing";
import { useCan } from "@/lib/permissions";
import { type SettingsAppRow, appEnvironmentsText, appSdkText, lastSeenShort, removeExplainer } from "@/lib/settings-apps";
import { Footnote, ReadOnlyNote, SettingsCard, SettingsEmpty, SettingsPage, SettingsTable, StatusLine } from "../settings/settings";
import "./apps.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/**
 * `/project/<project>/settings/apps` (Figma 01b Apps): the project's active apps, one row each with
 * its slug (and name when different), the environments and SDK its SDKs reported, and when data
 * last arrived. Holders of `capture.manage` (`manage_capture`: project admins, organization owners
 * and admins) get a ⋯ menu per row: Rename, Capture settings, Remove app (not on the default app,
 * which the API keeps). Everyone else reads the list. `initial` is null when the apps could not be
 * read; a row's `reports` is null when its SDK reports could not, and its cells show "–".
 */
export function AppsSettings({ project, initial, now }: { project: string; initial: SettingsAppRow[] | null; now: number }) {
  const router = useRouter();
  const manage = useCan("capture.manage").allowed;
  const [rows, setRows] = useState<SettingsAppRow[]>(initial ?? []);
  const [status, setStatus] = useState<Status>(null);
  const [renaming, setRenaming] = useState<ManagedApp | null>(null);
  const [removing, setRemoving] = useState<ManagedApp | null>(null);

  const connect = (
    <Link className="ah-btn ah-btn--primary ah-btn--sm" href={connectPath(project)}>
      Connect an app
    </Link>
  );

  const renamed = (id: string, name: string) => {
    setRows((list) => list.map((r) => (r.app.id === id ? { ...r, app: { ...r.app, name } } : r)));
    setRenaming(null);
    setStatus({ tone: "ok", text: `Renamed to ${name}. SDKs keep sending the same app name.` });
  };

  const removed = (app: ManagedApp) => {
    setRows((list) => list.filter((r) => r.app.id !== app.id));
    setRemoving(null);
    setStatus({ tone: "ok", text: `Removed ${app.slug}. Data sent as ${app.slug} is rejected for 30 days.` });
  };

  return (
    <SettingsPage title="Apps" lead="The services that send data here. A new app name in an SDK creates one." actions={initial !== null ? connect : null}>
      {initial !== null && !manage && rows.length > 0 ? <ReadOnlyNote>You can see the apps. Only project admins can rename or remove them.</ReadOnlyNote> : null}
      <StatusLine status={status} />
      {initial === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s apps. Reload the page to try again.
        </p>
      ) : rows.length === 0 ? (
        <SettingsCard>
          <SettingsEmpty title="No apps yet" action={connect}>
            An app appears when an SDK sends its first request.
          </SettingsEmpty>
        </SettingsCard>
      ) : (
        <>
          <SettingsCard>
            <SettingsTable
              label="Apps"
              head={
                <tr>
                  <th scope="col">App</th>
                  <th scope="col">Environments</th>
                  <th scope="col">SDK</th>
                  <th scope="col">Last seen</th>
                  <th scope="col" className="act">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              }
            >
              {rows.map((r) => {
                const { app } = r;
                const actions: RowAction[] = manage
                  ? [
                      {
                        label: "Rename",
                        onSelect: () => {
                          setStatus(null);
                          setRenaming(app);
                        },
                      },
                      { label: "Capture settings", onSelect: () => router.push(capturePath(project, app.slug)) },
                      ...(app.is_default
                        ? []
                        : [
                            {
                              label: "Remove app",
                              danger: true,
                              onSelect: () => {
                                setStatus(null);
                                setRemoving(app);
                              },
                            },
                          ]),
                    ]
                  : [];
                return (
                  <tr key={app.id}>
                    <th scope="row">
                      <span className="sa-app">
                        <code className="sa-slug">{app.slug}</code>
                        {app.name && app.name !== app.slug ? <span className="sa-name">{app.name}</span> : null}
                      </span>
                    </th>
                    <td>{appEnvironmentsText(r.reports)}</td>
                    <td>{appSdkText(r.reports)}</td>
                    <td>{app.last_seen_at ? <time dateTime={app.last_seen_at}>{lastSeenShort(app.last_seen_at, now)}</time> : lastSeenShort(null, now)}</td>
                    <td className="act">{actions.length > 0 ? <RowMenu label={`Actions for ${app.slug}`} actions={actions} /> : null}</td>
                  </tr>
                );
              })}
            </SettingsTable>
          </SettingsCard>
          {manage ? <Footnote>⋯ on a row: Rename, Capture settings, Remove app.</Footnote> : null}
        </>
      )}

      {renaming ? <RenameDialog project={project} app={renaming} onClose={() => setRenaming(null)} onRenamed={renamed} /> : null}
      {manage ? <RemoveDialog project={project} app={removing} onCancel={() => setRemoving(null)} onRemoved={removed} /> : null}
    </SettingsPage>
  );
}

/** Rename: a name field; the slug SDKs send stays. Escape cancels. */
function RenameDialog({ project, app, onClose, onRenamed }: { project: string; app: ManagedApp; onClose: () => void; onRenamed: (id: string, name: string) => void }) {
  const [name, setName] = useState(app.name);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const fieldId = useId();
  const errId = useId();

  useEffect(() => {
    input.current?.select();
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const checked = checkAppName(name);
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    if (checked.name === app.name) {
      onClose();
      return;
    }
    start(async () => {
      const result = await renameApp(project, app.id, checked.name);
      if (result.ok) onRenamed(app.id, result.name);
      else setError(result.error);
    });
  };

  return (
    <Dialog onClose={onClose} locked={pending} labelledBy={titleId}>
      <form onSubmit={submit} noValidate>
        <div className="ah-dialog__head">
          <h2 id={titleId}>Rename {app.slug}</h2>
          <p>The name shown in APILens. SDKs keep sending {app.slug}.</p>
        </div>
        <div className="ah-dialog__body">
          <div className="ob-f">
            <label className="ob-l" htmlFor={fieldId}>
              Name
            </label>
            <div className={`st-input${error ? " bad" : ""}`}>
              <input
                ref={input}
                id={fieldId}
                value={name}
                maxLength={MAX_APP_NAME + 20}
                autoComplete="off"
                spellCheck={false}
                disabled={pending}
                aria-invalid={error !== null}
                aria-describedby={error ? errId : undefined}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
              />
            </div>
            {error ? (
              <p id={errId} className="ob-err" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose} disabled={pending}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
            Rename
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Remove app: the shared confirmation dialog, asking for the app's slug; focus starts on Cancel. */
function RemoveDialog({ project, app, onCancel, onRemoved }: { project: string; app: ManagedApp | null; onCancel: () => void; onRemoved: (app: ManagedApp) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const confirm = () => {
    if (!app || pending) return;
    start(async () => {
      const result = await removeApp(project, app.id);
      if (result.ok) {
        setError(null);
        onRemoved(app);
      } else setError(result.error);
    });
  };

  return (
    <ConfirmDialog
      open={app !== null}
      title={`Remove ${app?.slug ?? "this app"}?`}
      phrase={app?.slug ?? ""}
      actionLabel="Remove app"
      pending={pending}
      error={error}
      onConfirm={confirm}
      onCancel={() => {
        setError(null);
        onCancel();
      }}
    >
      <p>{app ? removeExplainer(app) : ""}</p>
    </ConfirmDialog>
  );
}
