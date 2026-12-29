"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState, useTransition } from "react";
import { deleteProjectNow, pauseProjectIngest, renameProjectSlug } from "@/app/project/[project]/settings/danger-actions";
import type { ProjectDetail } from "@/lib/identity";
import { PROJECT_SLUG_CHECK_PATH, type SlugStatus, checkableSlug, createSlugChecker } from "@/lib/org-slug";
import { useCan } from "@/lib/permissions";
import { renameSlugError } from "@/lib/project-general";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import { orgHref, projectHref } from "@/lib/routes";
import { ConfirmDialog } from "../confirm-dialog";
import { Dialog } from "../dialog";
import { useReauth } from "../reauth-dialog";
import { SettingRow, SettingsCard } from "../settings/settings";
import "./danger.css";

type Status = { tone: "ok" | "err"; text: string } | null;
type Which = "pause" | "rename" | "delete" | null;

/** Where a deleted project's admin lands: Organization settings > General, with a status message. */
export function deletedHref(org: string, slug: string): string {
  return `${orgHref(org, "general")}?${new URLSearchParams({ deleted: slug })}`;
}

/**
 * The Danger zone card at the bottom of `/project/<project>/settings` (#821; Figma 5.13 01 General):
 * pause data collection (typed project name), change the project slug (a dialog with the new slug,
 * its availability checked as in onboarding; old links redirect) and delete the project (typed
 * slug; restorable for 7 days). Only holders of `project.delete` see it. A paused project is
 * resumed from the notice at the top of the page, so this card only offers Pause.
 */
export function DangerCard({
  project,
  org,
  current,
  onChange,
  renamedFrom,
}: {
  project: string;
  org: string;
  current: ProjectDetail;
  onChange: (p: ProjectDetail) => void;
  renamedFrom: string | null;
}) {
  const router = useRouter();
  const allowed = useCan("project.delete").allowed;
  const [dialog, setDialog] = useState<Which>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(renamedFrom ? { tone: "ok", text: `Slug changed. Links to /project/${renamedFrom} now redirect here.` } : null);
  const [pending, start] = useTransition();
  // Renaming and deleting need a recent sign-in (D12): reauth_required opens the dialog, then retries once.
  const { withReauth, dialog: reauthDialog } = useReauth();

  const open = (which: Exclude<Which, null>) => {
    setDialogError(null);
    setStatus(null);
    setDialog(which);
  };
  const close = () => {
    if (pending) return;
    setDialog(null);
    setDialogError(null);
  };

  const onPause = (typed: string) => {
    start(async () => {
      const result = await withReauth(() => pauseProjectIngest(project, typed));
      if (result.ok) {
        onChange(result.project);
        setDialog(null);
        setStatus({ tone: "ok", text: "Data collection paused. Resume it from the notice at the top of the page." });
      } else if (result.code !== REAUTH_CANCELLED) setDialogError(result.error);
    });
  };

  const onRename = (wanted: string) => {
    start(async () => {
      const result = await withReauth(() => renameProjectSlug(project, wanted));
      if (result.ok) {
        // The URL carries the slug: go to the same section under the new one.
        router.replace(`${projectHref(result.project.slug, "settings")}?${new URLSearchParams({ renamed: current.slug })}#danger`);
      } else if (result.code !== REAUTH_CANCELLED) setDialogError(result.error);
    });
  };

  const onDelete = (typed: string) => {
    start(async () => {
      const result = await withReauth(() => deleteProjectNow(project, typed));
      if (result.ok) router.replace(deletedHref(org, result.deleted.slug));
      else if (result.code !== REAUTH_CANCELLED) setDialogError(result.error);
    });
  };

  if (!allowed) return null;
  const paused = current.paused_at !== null;

  return (
    <>
      <SettingsCard id="danger" title="Danger zone" description="Only project admins see this." tone="danger">
        {paused ? null : (
          <SettingRow label="Pause data collection" description="Ingest refuses new data until you resume.">
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => open("pause")} disabled={pending}>
              Pause
            </button>
          </SettingRow>
        )}
        <SettingRow label="Change slug" description="Old links redirect for 30 days.">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => open("rename")} disabled={pending}>
            Change slug
          </button>
        </SettingRow>
        <SettingRow label="Delete project" description="Restorable for 7 days by an org admin.">
          <button type="button" className="ah-btn ah-btn--sm ah-btn--danger" onClick={() => open("delete")} disabled={pending}>
            Delete project
          </button>
        </SettingRow>
        <p className={`st-card__status${status ? ` st-card__status--${status.tone}` : ""}`} role="status" aria-live="polite">
          {status?.text ?? ""}
        </p>
      </SettingsCard>

      <ConfirmDialog
        open={dialog === "pause"}
        title={`Pause data collection for ${current.name}?`}
        phrase={current.name}
        actionLabel="Pause data collection"
        pending={pending}
        error={dialog === "pause" ? dialogError : null}
        onConfirm={onPause}
        onCancel={close}
      >
        <p>Ingest refuses data sent with this project’s keys until someone resumes it. Data sent while paused is lost. Stored data stays.</p>
      </ConfirmDialog>
      <RenameDialog open={dialog === "rename"} current={current} pending={pending} error={dialog === "rename" ? dialogError : null} onConfirm={onRename} onCancel={close} />
      <ConfirmDialog
        open={dialog === "delete"}
        title={`Delete ${current.name}?`}
        phrase={current.slug}
        actionLabel="Delete project"
        pending={pending}
        error={dialog === "delete" ? dialogError : null}
        onConfirm={onDelete}
        onCancel={close}
      >
        <p>It disappears for everyone and ingest stops right away. An org admin can restore it for 7 days, then its data is removed.</p>
      </ConfirmDialog>
      {reauthDialog}
    </>
  );
}

/**
 * Change slug: the new slug typed in the dialog, its availability shown inside the field (checked
 * as in onboarding), then the change. The title and the line under it name the new slug.
 */
function RenameDialog({
  open,
  current,
  pending,
  error,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  current: ProjectDetail;
  pending: boolean;
  error: string | null;
  onConfirm: (slug: string) => void;
  onCancel: () => void;
}) {
  const [slug, setSlug] = useState("");
  const [slugError, setSlugError] = useState<string | null>(null);
  const [checked, setChecked] = useState<{ slug: string; status: SlugStatus } | null>(null);
  const checker = useRef<ReturnType<typeof createSlugChecker> | null>(null);

  useEffect(() => {
    const c = createSlugChecker({ path: PROJECT_SLUG_CHECK_PATH, onResult: (s, st) => setChecked({ slug: s, status: st }) });
    checker.current = c;
    return () => c.cancel();
  }, []);

  useEffect(() => {
    if (open) return;
    setSlug("");
    setSlugError(null);
  }, [open]);

  const wanted = slug.trim();
  // Checked from an effect declared after the one above, so the checker exists even when the first
  // keystroke lands right after hydration, before passive effects ran (as in onboarding's create
  // steps). Checking from the change handler left that keystroke on "Checking…" for good (#1040).
  useEffect(() => {
    if (wanted === current.slug) checker.current?.cancel();
    else checker.current?.check(wanted);
  }, [wanted, current.slug]);
  const slugStatus: SlugStatus =
    checked?.slug === wanted ? checked.status : checkableSlug(wanted) && wanted !== current.slug ? { kind: "checking" } : { kind: "idle" };

  const change = (value: string) => {
    setSlug(value.toLowerCase().replace(/\s+/g, "-"));
    setSlugError(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const problem = renameSlugError(current.slug, wanted);
    if (problem) {
      setSlugError(problem);
      document.getElementById("pdz-slug")?.focus();
      return;
    }
    if (slugStatus.kind === "taken") {
      setSlugError("That slug is taken or reserved. Try another one.");
      return;
    }
    onConfirm(wanted);
  };

  const bad = slugError !== null || slugStatus.kind === "taken";
  const shown = wanted || "the new slug";
  return (
    <Dialog open={open} onClose={onCancel} locked={pending} labelledBy="pdz-rename-t" describedBy="pdz-rename-p">
      <form className="ah-dialog__in" onSubmit={submit} noValidate>
        <h2 id="pdz-rename-t">{wanted ? `Change the slug to ${wanted}?` : "Change the project slug"}</h2>
        <div id="pdz-rename-p" className="ah-dialog__p">
          <p>
            The project moves to /project/{shown}. Old links redirect, and {current.slug} stays reserved for 30 days. SDKs keep working.
          </p>
        </div>
        <div className="ah-dialog__field">
          <label className="ah-dialog__label" htmlFor="pdz-slug">
            New slug
          </label>
          <div className={`ob-in pdz-in${bad ? " bad" : ""}`}>
            <input
              id="pdz-slug"
              value={slug}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={current.slug}
              maxLength={63}
              disabled={pending}
              onChange={(e) => change(e.target.value)}
              aria-invalid={bad ? true : undefined}
              aria-describedby={bad ? "pdz-slug-err" : undefined}
            />
            <span className="r" aria-live="polite">
              {slugError ? null : slugStatus.kind === "available" ? (
                "✓ Available"
              ) : slugStatus.kind === "checking" ? (
                <span className="pdz-muted">Checking…</span>
              ) : slugStatus.kind === "taken" ? (
                <span className="pdz-bad">Taken</span>
              ) : null}
            </span>
          </div>
          {slugError ? (
            <p id="pdz-slug-err" className="st-field-err">
              {slugError}
            </p>
          ) : slugStatus.kind === "taken" ? (
            <p id="pdz-slug-err" className="st-field-err">
              That slug is taken or reserved.
              {slugStatus.suggestions.length > 0 ? ` Try ${slugStatus.suggestions.join(", ")}.` : " Project slugs are unique across APILens."}
            </p>
          ) : null}
        </div>
        {error ? (
          <p className="ob-err" role="alert">
            {error}
          </p>
        ) : null}
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onCancel} disabled={pending}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending || wanted === ""}>
            Change slug
          </button>
        </div>
      </form>
    </Dialog>
  );
}
