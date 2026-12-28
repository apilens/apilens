"use client";

import { type FormEvent, useState, useTransition } from "react";
import { resumeProjectIngest, saveProjectGeneral } from "@/app/project/[project]/settings/general-actions";
import type { ProjectDetail } from "@/lib/identity";
import { formatDay, formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { type GeneralDraft, type GeneralErrors, PROJECT_DESCRIPTION_MAX, PROJECT_NAME_MAX, checkGeneral, generalDraftOf } from "@/lib/project-general";
import { useTimeZone } from "@/lib/time-zone-context";
import { CopyAction } from "../copy-action";
import { Notice } from "../notice";
import { ReadOnlyNote, SaveBar, SettingRow, SettingsCard, SettingsPage } from "../settings/settings";
import { DangerCard } from "./danger";
import "./general.css";

/** The project and the names of the people its fields name (by user id); null when the API could not answer. */
export type GeneralLoad = { project: ProjectDetail; names: Record<string, string> } | null;

type Status = { tone: "ok" | "err"; text: string } | null;

/** The page's one-line lead (Figma 5.13, 01 General). */
export const GENERAL_LEAD = "The project’s name and the ids you use in the CLI and API.";

/**
 * `/project/<project>/settings` (#815; Figma 5.13 01 General): the project's details (name and
 * description), its identifiers (slug, project ID, who created it and when) and, for holders of
 * `project.delete`, the Danger zone (pause, change slug, delete). A paused project shows a notice
 * at the top with Resume for those who may resume it. Holders of `project.update` (project admins
 * and editors) edit the details; everyone else sees them greyed.
 */
export function ProjectGeneralSettings({
  project,
  org,
  loaded,
  renamedFrom = null,
}: {
  project: string;
  org: string;
  loaded: GeneralLoad;
  renamedFrom?: string | null;
}) {
  const edit = useCan("project.update").allowed;
  return (
    <SettingsPage title="General" lead={GENERAL_LEAD}>
      {loaded === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s settings. Reload the page to try again.
        </p>
      ) : (
        <GeneralBody key={loaded.project.id} project={project} org={org} initial={loaded.project} names={loaded.names} edit={edit} renamedFrom={renamedFrom} />
      )}
    </SettingsPage>
  );
}

function GeneralBody({
  project,
  org,
  initial,
  names,
  edit,
  renamedFrom,
}: {
  project: string;
  org: string;
  initial: ProjectDetail;
  names: Record<string, string>;
  edit: boolean;
  renamedFrom: string | null;
}) {
  const [current, setCurrent] = useState(initial);
  return (
    <>
      {current.paused_at ? <PausedNotice project={project} detail={current} names={names} onResumed={setCurrent} /> : null}
      {edit ? null : (
        <ReadOnlyNote>
          <b>You can view these settings.</b> Only project admins and editors can change them.
        </ReadOnlyNote>
      )}
      <DetailsCard project={project} current={current} edit={edit} onSaved={setCurrent} />
      <IdentifiersCard detail={current} names={names} />
      <DangerCard project={project} org={org} current={current} onChange={setCurrent} renamedFrom={renamedFrom} />
    </>
  );
}

function PausedNotice({ project, detail, names, onResumed }: { project: string; detail: ProjectDetail; names: Record<string, string>; onResumed: (p: ProjectDetail) => void }) {
  const tz = useTimeZone();
  const resume = useCan("project.delete").allowed;
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const by = detail.paused_by ? names[detail.paused_by] : undefined;
  const since = detail.paused_at ? formatDay(detail.paused_at, tz) : "";

  const onResume = () => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await resumeProjectIngest(project);
      if (result.ok) onResumed(result.project);
      else setError(result.error);
    });
  };

  return (
    <Notice
      tone="warn"
      role="region"
      titleId="pgen-paused"
      title="Ingest is paused"
      action={
        resume ? (
          <button type="button" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} onClick={onResume} disabled={pending}>
            Resume ingest
          </button>
        ) : null
      }
    >
      <p>
        Since <time dateTime={detail.paused_at ?? undefined} title={detail.paused_at ? formatExact(detail.paused_at, tz) : undefined}>{since}</time>
        {by ? <> by {by}</> : null}. New data is refused; the dashboard still works.
        {resume ? null : " A project admin can resume it."}
      </p>
      {error ? (
        <p className="ob-err" role="alert">
          {error}
        </p>
      ) : null}
    </Notice>
  );
}

function DetailsCard({ project, current, edit, onSaved }: { project: string; current: ProjectDetail; edit: boolean; onSaved: (p: ProjectDetail) => void }) {
  const [draft, setDraft] = useState<GeneralDraft>(() => generalDraftOf(current));
  const [errors, setErrors] = useState<GeneralErrors>({});
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();
  const saved = generalDraftOf(current);
  const dirty = draft.name !== saved.name || draft.description !== saved.description;
  const count = [...draft.description.trim()].length;
  const over = count > PROJECT_DESCRIPTION_MAX;
  const descError = errors.description ?? (over ? `${count} / ${PROJECT_DESCRIPTION_MAX} characters. Shorten it to save.` : undefined);

  const change = (field: keyof GeneralDraft, value: string) => {
    setDraft((d) => ({ ...d, [field]: value }));
    setErrors((e) => ({ ...e, [field]: undefined }));
    setStatus(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!edit || !dirty || pending) return;
    const checked = checkGeneral(saved, draft);
    if (!checked.ok) {
      setErrors(checked.errors);
      setStatus({ tone: "err", text: "Fix the highlighted fields to save." });
      document.getElementById(checked.errors.name ? "pgen-name" : "pgen-description")?.focus();
      return;
    }
    start(async () => {
      const result = await saveProjectGeneral(project, saved, draft);
      if (!result.ok) {
        setErrors(result.errors ?? {});
        setStatus({ tone: "err", text: result.error });
        return;
      }
      onSaved(result.project);
      setDraft(generalDraftOf(result.project));
      setErrors({});
      setStatus({ tone: "ok", text: "Saved." });
    });
  };

  const reset = () => {
    setDraft(saved);
    setErrors({});
    setStatus(null);
  };

  return (
    <form className="pgen-form" onSubmit={submit} aria-labelledby="pgen-details-title" noValidate>
      <SettingsCard title="Details" id="pgen-details">
        <SettingRow label="Name" description="Shown in the sidebar and in lists." htmlFor="pgen-name">
          <div className="st-field">
            <div className={`st-input${errors.name ? " bad" : ""}`}>
              <input
                id="pgen-name"
                name="name"
                autoComplete="off"
                maxLength={PROJECT_NAME_MAX + 20}
                value={draft.name}
                disabled={!edit || pending}
                onChange={(e) => change("name", e.target.value)}
                aria-invalid={errors.name ? true : undefined}
                aria-describedby={errors.name ? "pgen-name-err" : undefined}
              />
            </div>
            {errors.name ? (
              <p id="pgen-name-err" className="st-field-err">
                {errors.name}
              </p>
            ) : null}
          </div>
        </SettingRow>
        <SettingRow label="Description" description="Optional. What this project monitors." htmlFor="pgen-description">
          <div className="st-field">
            <div className={`st-input${descError ? " bad" : ""}`}>
              <input
                id="pgen-description"
                name="description"
                autoComplete="off"
                placeholder={edit ? "Catalogue, cart and checkout." : "No description yet."}
                value={draft.description}
                disabled={!edit || pending}
                onChange={(e) => change("description", e.target.value)}
                aria-invalid={descError ? true : undefined}
                aria-describedby={descError ? "pgen-description-err" : undefined}
              />
            </div>
            {descError ? (
              <p id="pgen-description-err" className="st-field-err">
                {descError}
              </p>
            ) : null}
          </div>
        </SettingRow>
      </SettingsCard>
      {edit ? <SaveBar dirty={dirty} pending={pending} status={status} onDiscard={reset} /> : null}
    </form>
  );
}

function IdentifiersCard({ detail, names }: { detail: ProjectDetail; names: Record<string, string> }) {
  const tz = useTimeZone();
  // The date always; who created it only when that was recorded (#999: not "Not recorded · Nov 6").
  const creator = detail.created_by === null ? null : (names[detail.created_by] ?? "a former member");
  return (
    <SettingsCard title="Identifiers" id="pgen-ids">
      <SettingRow label="Slug" description="Used in URLs and the CLI." htmlFor="pgen-slug">
        <IdValue id="pgen-slug" value={detail.slug} label="slug" />
      </SettingRow>
      <SettingRow label="Project ID" description="Never changes." htmlFor="pgen-id">
        <IdValue id="pgen-id" value={detail.id} label="project ID" />
      </SettingRow>
      <SettingRow label="Created">
        <span className="pgen-created">
          <time dateTime={detail.created_at} title={formatExact(detail.created_at, tz)}>
            {formatDay(detail.created_at, tz)}
          </time>
          {creator ? ` by ${creator}` : null}
        </span>
      </SettingRow>
    </SettingsCard>
  );
}

/** A read-only mono value with its Copy button. */
function IdValue({ id, value, label }: { id: string; value: string; label: string }) {
  return (
    <>
      <div className="st-input st-input--mono">
        <input id={id} value={value} readOnly spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
      </div>
      <CopyAction text={() => value} ariaLabel={`Copy ${label}`} />
    </>
  );
}
