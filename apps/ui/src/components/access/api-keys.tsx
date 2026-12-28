"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState, useTransition } from "react";
import { createApiKey, revokeApiKey, rotateApiKey, updateApiKeyAccess } from "@/app/project/[project]/access/keys-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { type RowAction, RowMenu } from "@/components/row-menu";
import { Dialog } from "@/components/dialog";
import { useReauth } from "@/components/reauth-dialog";
import {
  DEFAULT_OVERLAP,
  EXPIRY_CHOICES,
  type ExpiryChoice,
  INACTIVE_PARAM,
  KEYS_PAGE,
  KEYS_READ_ONLY,
  type KeyAccess,
  type KeyView,
  MAX_KEY_NAME,
  ROTATE_OVERLAPS,
  SCOPES,
  STATE_PARAM,
  accessOf,
  canRotate,
  checkKeyName,
  expiresInText,
  expiryFor,
  isIngestKey,
  keyState,
  keyStateLabel,
  keyView,
  keysInView,
  keysPath,
  limitsText,
  maskedKey,
  overlapText,
  parseKeyFilter,
  permissionSummary,
  relativeTime,
  revealAppHint,
  revealSnippet,
  rotatedText,
  scopesLabel,
  sdkText,
  todayIn,
  withCreated,
  withRotated,
} from "@/lib/api-keys";
import { activeApps } from "@/lib/app-manage";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import type { ApiKey, ApiKeyScope, CreatedApiKey, ManagedApp, RotateOverlap, RotatedApiKey } from "@/lib/identity";
import { type SearchParams, hrefWithoutPage, parsePage, slicePage } from "@/lib/pagination";
import { formatDay, formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { projectSectionHref } from "@/lib/project-settings";
import { AccessFields } from "./access-fields";
import { Pagination } from "../pagination/pagination";
import { useTimeZone } from "@/lib/time-zone-context";
import { Notice } from "../notice";
import { CopyAction } from "../copy-action";
import { ReadOnlyNote, Segmented, SettingsCard, SettingsEmpty, SettingsNote, SettingsPage, SettingsTable, StatusLine } from "../settings/settings";
import "./api-keys.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/** The project's apps as the keys page uses them: names for ids, and the ones a key can be limited to. */
interface AppsInfo {
  /** null when the project's apps could not be read. */
  pickable: ManagedApp[] | null;
  names: ReadonlyMap<string, string>;
  slugs: ReadonlyMap<string, string>;
}

/**
 * Access › API keys, `/project/<project>/access/keys` (#350, moved in #801, columns in #810, Figma 08):
 * the project's API keys, newest first, in two lists: Active (every key that still works) and
 * Revoked (expired or revoked, `?inactive=1`), each paged in the URL. A row shows the key's name
 * and prefix, what it can do (Ingest, Create apps, Read, and its app and environment limits when
 * it has some), last use (relative, with the SDK and version and the exact time on hover) and
 * expiry; its ⋯ menu rotates it (#811), limits it to apps, or revokes it. "Create key" opens a
 * dialog (name, scopes, app access, environment limits when the project's environments could be
 * read, optional expiry) that then shows the new key once, to copy; afterwards only the prefix is
 * ever shown. "Rotate" creates a successor and asks how long the old key keeps working, then shows
 * the new key once until "I have stored this key" is ticked; "Revoke" opens the shared
 * confirmation dialog, which asks for the key's name. Holders of `api_keys.create` /
 * `api_keys.revoke` see the controls; everyone else reads the list with a note saying why. The API
 * checks again. `initial` is null when the list could not be loaded, `apps` when the project's
 * apps could not, `environments` when the project's environments could not; `now` is the server's
 * clock so the first render matches. The Access section menu is the layout's (#1051).
 */
export function ApiKeysSettings({
  project,
  initial,
  apps,
  environments = null,
  params,
  now,
}: {
  project: string;
  projectName: string;
  initial: ApiKey[] | null;
  apps: ManagedApp[] | null;
  environments?: string[] | null;
  params: SearchParams;
  now: number;
}) {
  const router = useRouter();
  const tz = useTimeZone();
  const [keys, setKeys] = useState<ApiKey[]>(initial ?? []);
  const [status, setStatus] = useState<Status>(null);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [editing, setEditing] = useState<ApiKey | null>(null);
  const [rotating, setRotating] = useState<ApiKey | null>(null);
  // The server's clock for the first render; a rotation moves it on, so an old key stopped now reads Expired.
  const [clock, setClock] = useState(now);
  const canCreate = useCan("api_keys.create").allowed;
  const canRevoke = useCan("api_keys.revoke").allowed;
  const readOnly = !canCreate && !canRevoke;

  const info = useMemo<AppsInfo>(
    () => ({
      pickable: apps ? activeApps(apps) : null,
      names: new Map((apps ?? []).map((a) => [a.id, a.name])),
      slugs: new Map((apps ?? []).map((a) => [a.id, a.slug])),
    }),
    [apps],
  );

  // The list follows the URL; a change shows at once and the URL catches up.
  const urlView = keyView(parseKeyFilter(params));
  const [view, setViewState] = useState<KeyView>(urlView);
  useEffect(() => setViewState(urlView), [urlView]);
  const active = keysInView(keys, "active", clock);
  const inactive = keysInView(keys, "revoked", clock);
  const shown = view === "active" ? active : inactive;
  const settled = view === urlView;
  const { rows, window: w } = slicePage(shown, parsePage(settled ? params : {}, KEYS_PAGE));

  // Switching lists starts again at page 1.
  const setView = (next: KeyView) => {
    setViewState(next);
    router.replace(hrefWithoutPage(keysPath(project), params, { [STATE_PARAM]: null, [INACTIVE_PARAM]: next === "revoked" ? "1" : null }), { scroll: false });
  };

  const created = (key: CreatedApiKey) => {
    const { key: _raw, ...listed } = key;
    setKeys((list) => withCreated(list, listed));
    setStatus({ tone: "ok", text: `Created ${key.name}.` });
  };

  const revoked = (id: string, key: ApiKey | null) => {
    setKeys((list) => list.map((k) => (k.id === id ? (key ?? { ...k, revoked_at: k.revoked_at ?? new Date().toISOString() }) : k)));
    const name = keys.find((k) => k.id === id)?.name ?? "the key";
    setRevoking(null);
    setStatus({ tone: "ok", text: `Revoked ${name}. Requests using it are rejected from now on.` });
  };

  const rotated = (result: RotatedApiKey) => {
    const { key: _raw, previous, ...next } = result;
    setClock(Date.now());
    setKeys((list) => withRotated(list, next, previous));
    setStatus({ tone: "ok", text: rotatedText(previous, tz) });
  };

  const saved = (key: ApiKey) => {
    setKeys((list) => list.map((k) => (k.id === key.id ? key : k)));
    setEditing(null);
    setStatus({ tone: "ok", text: `Updated ${key.name}: ${permissionSummary(key)}.` });
  };

  const create = () => {
    setStatus(null);
    setCreating(true);
  };
  const createButton = canCreate ? (
    <button type="button" className="ah-btn ah-btn--sm ah-btn--primary" onClick={create}>
      Create key
    </button>
  ) : null;

  return (
    <SettingsPage wide title="API keys" lead="Keys let your SDKs send data and your scripts read it. A key is shown once." actions={initial !== null ? createButton : null}>
      {readOnly && initial !== null ? <ReadOnlyNote>{KEYS_READ_ONLY}</ReadOnlyNote> : null}
      <StatusLine status={status} />
      {initial === null ? (
        <Notice tone="error">Couldn’t load the API keys. Reload the page to try again.</Notice>
      ) : keys.length === 0 ? (
        <SettingsCard>
          <SettingsEmpty title="No keys yet" action={createButton}>
            Create a key for your SDK to send data. <Link className="cp-link" href={projectSectionHref(project, { slug: "sdk" })}>Set up the SDK</Link>
          </SettingsEmpty>
        </SettingsCard>
      ) : (
        <>
          <div>
            <Segmented
              label="Which keys"
              value={view}
              options={[
                { value: "active", label: `Active · ${active.length}` },
                { value: "revoked", label: `Revoked · ${inactive.length}` },
              ]}
              onChange={setView}
            />
          </div>
          <SettingsCard>
            {shown.length === 0 ? (
              view === "active" ? (
                <SettingsEmpty title="No active keys" action={createButton}>
                  Every key is expired or revoked. Create one for your SDK to send data.
                </SettingsEmpty>
              ) : (
                <SettingsEmpty title="No revoked keys">Keys you revoke, and keys past their expiry, are listed here.</SettingsEmpty>
              )
            ) : (
              <SettingsTable
                label={view === "active" ? "Active API keys" : "Revoked and expired API keys"}
                head={
                  <tr>
                    <th scope="col">Key</th>
                    <th scope="col">Can</th>
                    <th scope="col">Last used</th>
                    <th scope="col">{view === "active" ? "Expires" : "Stopped"}</th>
                    <th scope="col" className="act">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                }
              >
                {rows.map((k) => (
                  <KeyRow
                    key={k.id}
                    apiKey={k}
                    info={info}
                    now={clock}
                    canEdit={canCreate}
                    canRevoke={canRevoke}
                    onEdit={() => {
                      setStatus(null);
                      setEditing(k);
                    }}
                    onRotate={() => {
                      setStatus(null);
                      setRotating(k);
                    }}
                    onRevoke={() => {
                      setStatus(null);
                      setRevoking(k);
                    }}
                  />
                ))}
              </SettingsTable>
            )}
          </SettingsCard>
          <Pagination pathname={keysPath(project)} params={params} total={w.total} {...KEYS_PAGE} label="API key pages" />
          {!readOnly && view === "active" && shown.length > 0 ? (
            <SettingsNote>⋯ on a row: Rotate (the old key keeps working for an overlap you choose), Limit to apps, Revoke.</SettingsNote>
          ) : null}
        </>
      )}

      {canCreate ? <CreateKeyDialog project={project} info={info} environments={environments} open={creating} onClose={() => setCreating(false)} onCreated={created} /> : null}
      {rotating ? <RotateDialog project={project} apiKey={rotating} info={info} onClose={() => setRotating(null)} onRotated={rotated} /> : null}
      {editing ? <AccessDialog project={project} apiKey={editing} info={info} onClose={() => setEditing(null)} onSaved={saved} /> : null}
      {canRevoke ? <RevokeDialog project={project} apiKey={revoking} onCancel={() => setRevoking(null)} onRevoked={revoked} /> : null}
    </SettingsPage>
  );
}

interface RowProps {
  apiKey: ApiKey;
  info: AppsInfo;
  now: number;
  canEdit: boolean;
  canRevoke: boolean;
  onEdit: () => void;
  onRotate: () => void;
  onRevoke: () => void;
}

/** What a key can do, as labels: Ingest, Create apps, Read. */
function scopeBadges(k: ApiKey): string[] {
  const scopes = k.scopes ?? [];
  const out: string[] = [];
  if (scopes.includes("ingest")) out.push("Ingest");
  if (isIngestKey(k) && accessOf(k).canCreateApps) out.push("Create apps");
  if (scopes.includes("read")) out.push("Read");
  return out.length > 0 ? out : ["No access"];
}

/** "in 21 days" for the Expires column. */
const untilText = (expiresAt: string, now: number) => expiresInText(expiresAt, now).replace(/^Expires /, "");

function KeyRow({ apiKey: k, info, now, canEdit, canRevoke, onEdit, onRotate, onRevoke }: RowProps) {
  const tz = useTimeZone();
  const state = keyState(k, now);
  const ingest = isIngestKey(k);
  const limits = limitsText(k, info.names);
  const limited = limits !== "" && limits !== "All apps · All environments";
  const sdk = sdkText(k.last_used_sdk);
  const actions: RowAction[] = [];
  if (canEdit && state !== "revoked" && canRotate(k, now)) actions.push({ label: "Rotate", onSelect: onRotate });
  if (canEdit && ingest && state !== "expired" && state !== "revoked") actions.push({ label: "Limit to apps", onSelect: onEdit });
  if (canRevoke && state !== "revoked") actions.push({ label: "Revoke", danger: true, onSelect: onRevoke });
  return (
    <tr className={`is-${state}`}>
      <th scope="row">
        <span className="ak-key-cell">
          <span className="ak-name">
            {k.name}
            {state === "expiring" || state === "rotating" ? (
              <span className={`ah-badge ah-badge--${state}`} title={k.expires_at ? `Stops working ${formatExact(k.expires_at, tz)}` : undefined}>
                {keyStateLabel(k, tz, now)}
              </span>
            ) : null}
          </span>
          <code className="ak-prefix">{maskedKey(k.prefix)}</code>
        </span>
      </th>
      <td>
        <span className="ak-can">
          {scopeBadges(k).map((b) => (
            <span key={b} className="ah-badge">
              {b}
            </span>
          ))}
        </span>
        {limited ? <span className="ak-sub">{limits}</span> : null}
      </td>
      <td>
        {k.last_used_at ? (
          <time dateTime={k.last_used_at} title={`${formatExact(k.last_used_at, tz)}${sdk ? ` · ${sdk}` : ""}`}>
            {relativeTime(k.last_used_at, tz, now)}
          </time>
        ) : (
          "Never"
        )}
      </td>
      <td>
        {state === "revoked" && k.revoked_at ? (
          <time dateTime={k.revoked_at} title={formatExact(k.revoked_at, tz)}>
            Revoked {formatDay(k.revoked_at, tz)}
          </time>
        ) : k.expires_at ? (
          <time dateTime={k.expires_at} title={formatExact(k.expires_at, tz)}>
            {state === "expired" ? `Expired ${formatDay(k.expires_at, tz)}` : untilText(k.expires_at, now)}
          </time>
        ) : (
          "Never"
        )}
      </td>
      <td className="act">{actions.length > 0 ? <RowMenu label={`Actions for ${k.name}`} actions={actions} /> : null}</td>
    </tr>
  );
}


/** Revoking asks for the key's name in the shared confirmation dialog (#802); focus starts on Cancel. */
function RevokeDialog({ project, apiKey, onCancel, onRevoked }: { project: string; apiKey: ApiKey | null; onCancel: () => void; onRevoked: (id: string, key: ApiKey | null) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const confirm = () => {
    if (!apiKey || pending) return;
    start(async () => {
      const result = await revokeApiKey(project, apiKey.id);
      if (result.ok) {
        setError(null);
        onRevoked(apiKey.id, result.key);
      } else setError(result.error);
    });
  };

  return (
    <ConfirmDialog
      open={apiKey !== null}
      title={`Revoke ${apiKey?.name ?? "this key"}?`}
      phrase={apiKey?.name ?? ""}
      actionLabel="Revoke key"
      pending={pending}
      error={error}
      onConfirm={confirm}
      onCancel={() => {
        setError(null);
        onCancel();
      }}
    >
      <p>
        Anything using <code>{apiKey ? maskedKey(apiKey.prefix) : ""}</code> stops working right away. This can’t be undone.
      </p>
    </ConfirmDialog>
  );
}

/** The access a dialog can submit, or why not. */
function accessProblem(a: KeyAccess): string | null {
  return a.appIds !== null && a.appIds.length === 0 ? "Choose at least one app, or allow all apps." : null;
}

/**
 * A modal `<dialog>` in two steps: the form, then the new key shown once. While the key is shown
 * Escape does nothing, so it cannot be dismissed by accident before it is copied; "Done" closes.
 */
function CreateKeyDialog({
  project,
  info,
  environments,
  open,
  onClose,
  onCreated,
}: {
  project: string;
  info: AppsInfo;
  environments: string[] | null;
  open: boolean;
  onClose: () => void;
  onCreated: (key: CreatedApiKey) => void;
}) {
  const [revealed, setRevealed] = useState<CreatedApiKey | null>(null);

  const close = () => {
    setRevealed(null);
    onClose();
  };

  return (
    <Dialog open={open} onClose={close} locked={revealed !== null} labelledBy="ak-dialog-title">
      {revealed ? (
        <RevealKey apiKey={revealed} slugs={info.slugs} onDone={close} />
      ) : (
        <CreateForm
          project={project}
          pickable={info.pickable}
          environments={environments}
          onCancel={close}
          onCreated={(key) => {
            setRevealed(key);
            onCreated(key);
          }}
        />
      )}
    </Dialog>
  );
}

function CreateForm({
  project,
  pickable,
  environments,
  onCancel,
  onCreated,
}: {
  project: string;
  pickable: ManagedApp[] | null;
  environments: string[] | null;
  onCancel: () => void;
  onCreated: (key: CreatedApiKey) => void;
}) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiKeyScope[]>(["ingest"]);
  const [access, setAccess] = useState<KeyAccess>({ canCreateApps: true, appIds: null });
  // null: every environment. The field is shown only when the project's environments were read.
  const [envs, setEnvs] = useState<string[] | null>(null);
  const pinnable = environments !== null && environments.length > 0;
  const tz = useTimeZone();
  const [expiry, setExpiry] = useState<ExpiryChoice>("never");
  const [date, setDate] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const input = useRef<HTMLInputElement>(null);
  // Creating a key needs a recent sign-in (D12): reauth_required opens the dialog, then retries once.
  const { withReauth, dialog: reauthDialog } = useReauth();

  useEffect(() => {
    input.current?.focus();
  }, []);

  const toggleScope = (scope: ApiKeyScope) => {
    setScopes((list) => (list.includes(scope) ? list.filter((s) => s !== scope) : [...list, scope]));
    setError(null);
  };

  const ingest = scopes.includes("ingest");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const checked = checkKeyName(name);
    if (!checked.ok) {
      setNameError(checked.error);
      input.current?.focus();
      return;
    }
    if (scopes.length === 0) {
      setError("Choose what the key may do.");
      return;
    }
    const problem = ingest ? accessProblem(access) : null;
    if (problem) {
      setError(problem);
      return;
    }
    if (ingest && pinnable && envs !== null && envs.length === 0) {
      setError("Choose at least one environment, or allow all environments.");
      return;
    }
    const when = expiryFor(expiry, date, tz);
    if (!when.ok) {
      setError(when.error);
      return;
    }
    start(async () => {
      const result = await withReauth(() =>
        createApiKey(project, {
          name: checked.name,
          scopes,
          expiresAt: when.expiresAt,
          ...(ingest ? { canCreateApps: access.appIds === null ? access.canCreateApps : false, appIds: access.appIds } : {}),
          ...(ingest && pinnable && envs !== null ? { environments: envs } : {}),
        }),
      );
      if (result.ok) onCreated(result.key);
      else if (result.code !== REAUTH_CANCELLED) setError(result.error);
    });
  };

  return (
    <>
      <form className="ak-form" onSubmit={submit} noValidate>
        <div className="ah-dialog__head">
          <h2 id="ak-dialog-title">Create a key</h2>
        </div>
        <div className="ah-dialog__body">
          <div className="ob-f">
            <label className="ob-l" htmlFor="ak-name">
              Name
            </label>
            <div className={`st-input${nameError ? " bad" : ""}`}>
              <input
                ref={input}
                id="ak-name"
                value={name}
                placeholder="Production backend"
                maxLength={MAX_KEY_NAME + 20}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={nameError !== null}
                aria-describedby={nameError ? "ak-name-err" : undefined}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameError(null);
                  setError(null);
                }}
              />
            </div>
            {nameError ? (
              <p id="ak-name-err" className="ob-err">
                {nameError}
              </p>
            ) : null}
          </div>

          <fieldset className="ob-f ak-scopes">
            <legend className="ob-l">Can</legend>
            {SCOPES.map((s) => (
              <label key={s.value} className={`ak-scope${scopes.includes(s.value) ? " on" : ""}`}>
                <input type="checkbox" checked={scopes.includes(s.value)} onChange={() => toggleScope(s.value)} />
                <span>
                  <b>{s.label}</b>
                  <span>{s.help}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {ingest ? (
            <AccessFields
              value={access}
              pickable={pickable}
              onChange={(next) => {
                setAccess(next);
                setError(null);
              }}
            />
          ) : null}

          {ingest && pinnable ? (
            <EnvironmentFields
              value={envs}
              options={environments}
              onChange={(next) => {
                setEnvs(next);
                setError(null);
              }}
            />
          ) : null}

          <div className="ob-f">
            <label className="ob-l" htmlFor="ak-expiry">
              Expires
            </label>
            <div className="ak-expiry">
              <div className="st-input">
                <select
                  id="ak-expiry"
                  value={expiry}
                  onChange={(e) => {
                    setExpiry(e.target.value as ExpiryChoice);
                    setError(null);
                  }}
                >
                  {EXPIRY_CHOICES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              {expiry === "custom" ? (
                <div className="st-input">
                  <input
                    type="date"
                    aria-label="Expiry date"
                    value={date}
                    min={todayIn(tz, Date.now() + 86_400_000)}
                    onChange={(e) => {
                      setDate(e.target.value);
                      setError(null);
                    }}
                  />
                </div>
              ) : null}
            </div>
          </div>

          {error ? (
            <p className="ob-err" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onCancel} disabled={pending}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
            Create key
          </button>
        </div>
      </form>
      {reauthDialog}
    </>
  );
}

/**
 * The new key, shown once. With `acknowledge` (after a rotation), "Done" stays disabled until "I
 * have stored this key" is ticked, since the old key stops working on its own.
 */
function RevealKey({ apiKey, slugs, onDone, acknowledge = false }: { apiKey: CreatedApiKey; slugs: ReadonlyMap<string, string>; onDone: () => void; acknowledge?: boolean }) {
  const tz = useTimeZone();
  const [stored, setStored] = useState(false);
  const [keyCopy, setKeyCopy] = useState<boolean | null>(null);
  const [snippetFailed, setSnippetFailed] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const access = accessOf(apiKey);
  const ingest = isIngestKey(apiKey);
  const snippet = revealSnippet(apiKey.key, access, slugs);

  useEffect(() => {
    copyButton.current?.focus();
  }, []);

  return (
    <div className="ak-reveal">
      <div className="ah-dialog__head">
        <h2 id="ak-dialog-title">Copy your new key</h2>
        <p>This is the only time it is shown. Store it somewhere safe.</p>
      </div>
      <div className="ah-dialog__body">
        <div className="ob-f">
          <label className="ob-l" htmlFor="ak-key">
            {apiKey.name} <small>{ingest ? permissionSummary(apiKey) : scopesLabel(apiKey.scopes)}{apiKey.expires_at ? ` · expires ${formatDay(apiKey.expires_at, tz)}` : ""}</small>
          </label>
          <div className="st-input st-input--mono ak-key">
            <input ref={field} id="ak-key" value={apiKey.key} readOnly spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
            <CopyAction
              ref={copyButton}
              className="ah-btn ah-btn--secondary ah-btn--sm"
              ariaLabel="Copy API key"
              text={() => apiKey.key}
              onResult={(ok) => {
                setKeyCopy(ok);
                if (!ok) field.current?.select();
              }}
            />
          </div>
          <p className="ak-copied" role="status" aria-live="polite">
            {keyCopy ? "Copied to the clipboard." : keyCopy === false ? "Couldn’t copy. The key is selected: copy it with your keyboard." : ""}
          </p>
        </div>
        {ingest ? (
          <div className="ob-f">
            <div className="ak-snippet__head">
              <p className="ob-l" id="ak-env-label">
                Environment for your service
              </p>
              <CopyAction className="ah-btn ah-btn--ghost ah-btn--sm" ariaLabel="Copy environment" text={() => snippet} onResult={(ok) => setSnippetFailed(!ok)} />
            </div>
            <pre className="ak-snippet" tabIndex={0} aria-labelledby="ak-env-label">
              {snippet}
            </pre>
            <p className="st-help">{revealAppHint(access)}</p>
            {snippetFailed ? (
              <p className="ak-copied" role="alert">
                Couldn’t copy. Select the lines and copy them with your keyboard.
              </p>
            ) : null}
          </div>
        ) : null}
        {acknowledge ? (
          <div className="ob-f">
            <label className={`ak-scope${stored ? " on" : ""}`}>
              <input type="checkbox" checked={stored} onChange={(e) => setStored(e.currentTarget.checked)} />
              <span>
                <b>I have stored this key</b>
                <span>You can’t see it again after you close this.</span>
              </span>
            </label>
          </div>
        ) : null}
      </div>
      <div className="ah-dialog__foot">
        <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={onDone} disabled={acknowledge && !stored}>
          Done
        </button>
      </div>
    </div>
  );
}

/** "Edit access": a modal to change an ingest key's app access (`PUT .../access`). Escape cancels. */
function AccessDialog({ project, apiKey, info, onClose, onSaved }: { project: string; apiKey: ApiKey; info: AppsInfo; onClose: () => void; onSaved: (key: ApiKey) => void }) {
  const [access, setAccess] = useState<KeyAccess>(() => accessOf(apiKey));
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const titleId = useId();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const problem = accessProblem(access);
    if (problem) {
      setError(problem);
      return;
    }
    start(async () => {
      const result = await updateApiKeyAccess(project, apiKey.id, access);
      if (result.ok) onSaved(result.key);
      else setError(result.error);
    });
  };

  return (
    <Dialog onClose={onClose} locked={pending} labelledBy={titleId}>
      <form className="ak-form" onSubmit={submit} noValidate>
        <div className="ah-dialog__head">
          <h2 id={titleId}>Limit {apiKey.name} to apps</h2>
          <p>
            <code>{maskedKey(apiKey.prefix)}</code> · changes apply to the next data the key sends, within a minute.
          </p>
        </div>
        <div className="ah-dialog__body">
          <AccessFields
            value={access}
            pickable={info.pickable}
            disabled={pending}
            onChange={(next) => {
              setAccess(next);
              setError(null);
            }}
          />
          {error ? (
            <p className="ob-err" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose} disabled={pending}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
            Save access
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The environments a new ingest key may send data for (#811, after #774): every environment (the
 * default), or only the ones picked from the project's visible environments.
 */
function EnvironmentFields({ value, options, onChange }: { value: string[] | null; options: readonly string[]; onChange: (next: string[] | null) => void }) {
  const id = useId();
  const [picked, setPicked] = useState<string[]>(value ?? []);
  const limited = value !== null;

  const pick = (name: string, on: boolean) => {
    const current = value ?? [];
    const next = on ? options.filter((n) => n === name || current.includes(n)) : current.filter((n) => n !== name);
    setPicked(next);
    onChange(next);
  };

  return (
    <fieldset className="ob-f ak-scopes">
      <legend className="ob-l">Environments it may send data for</legend>
      <label className={`ak-scope${!limited ? " on" : ""}`}>
        <input type="radio" name={`${id}-env`} checked={!limited} onChange={() => onChange(null)} />
        <span>
          <b>All environments</b>
          <span>Data from any environment is accepted, including new ones.</span>
        </span>
      </label>
      <label className={`ak-scope${limited ? " on" : ""}`}>
        <input type="radio" name={`${id}-env`} checked={limited} onChange={() => onChange(picked)} />
        <span>
          <b>Limit to environments</b>
          <span>Only the environments you pick. Data from any other environment is rejected.</span>
        </span>
      </label>
      {limited ? (
        <ul className="ak-picks" aria-label="Environments this key may send data for">
          {options.map((name) => (
            <li key={name}>
              <label>
                <input type="checkbox" checked={(value ?? []).includes(name)} onChange={(e) => pick(name, e.currentTarget.checked)} />
                <span>{name}</span>
              </label>
            </li>
          ))}
        </ul>
      ) : null}
    </fieldset>
  );
}

/**
 * "Rotate" (#811, D6): a modal in two steps. First it explains that a new key with the same access
 * replaces this one and asks how long the old key keeps working (Stop now, 24 hours, 7 days; 24
 * hours by default); focus starts on Cancel and Escape cancels. Rotating needs a recent sign-in
 * (D12). Then the new key is shown once: Escape does nothing and "Done" waits for "I have stored
 * this key". Focus goes back to the control that opened it when that is still on the page.
 */
function RotateDialog({ project, apiKey, info, onClose, onRotated }: { project: string; apiKey: ApiKey; info: AppsInfo; onClose: () => void; onRotated: (key: RotatedApiKey) => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const tz = useTimeZone();
  const [overlap, setOverlap] = useState<RotateOverlap>(DEFAULT_OVERLAP);
  const [revealed, setRevealed] = useState<RotatedApiKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const { withReauth, dialog: reauthDialog } = useReauth();
  const titleId = useId();
  const helpId = useId();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    start(async () => {
      const result = await withReauth(() => rotateApiKey(project, apiKey.id, overlap));
      if (result.ok) {
        setError(null);
        setRevealed(result.key);
        onRotated(result.key);
      } else if (result.code !== REAUTH_CANCELLED) setError(result.error);
    });
  };

  return (
    <Dialog onClose={onClose} locked={pending || revealed !== null} labelledBy={revealed ? "ak-dialog-title" : titleId} initialFocus={cancel}>
      {revealed ? (
        <RevealKey apiKey={revealed} slugs={info.slugs} onDone={onClose} acknowledge />
      ) : (
        <form className="ak-form" onSubmit={submit} noValidate>
          <div className="ah-dialog__head">
            <h2 id={titleId}>Rotate {apiKey.name}?</h2>
            <p>A new key is created. The old one keeps working for the overlap you pick, then stops.</p>
          </div>
          <div className="ah-dialog__body">
            <div className="ob-f">
              <p className="ob-l" aria-hidden="true">
                Old key keeps working for
              </p>
              <Segmented
                label="Old key keeps working for"
                value={overlap}
                disabled={pending}
                options={ROTATE_OVERLAPS}
                onChange={(o) => {
                  setOverlap(o);
                  setError(null);
                }}
              />
              <p id={helpId} className="st-help" aria-live="polite">
                {ROTATE_OVERLAPS.find((o) => o.value === overlap)?.help} {overlapText(overlap, apiKey.expires_at, tz)}
              </p>
            </div>
            {error ? (
              <p className="ob-err" role="alert">
                {error}
              </p>
            ) : null}
          </div>
          <div className="ah-dialog__foot">
            <button ref={cancel} type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose} disabled={pending}>
              Cancel
            </button>
            <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
              Rotate
            </button>
          </div>
        </form>
      )}
      {reauthDialog}
    </Dialog>
  );
}
