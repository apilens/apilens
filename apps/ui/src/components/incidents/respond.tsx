"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState, useTransition } from "react";
import { assignIncident, commentOnIncident, editIncidentTitle, muteUntilWorse, resolveOnNextDeploy, respondToIncident, setIncidentSeverity, type RespondResult } from "@/app/project/[project]/incidents/[ref]/actions";
import type { IncidentSeverity, IncidentState } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import "../org-settings/org-settings.css";
import "./incidents.css";

const SEVERITIES: IncidentSeverity[] = ["critical", "high", "medium", "low"];

type Assignee = { user_id: string; name: string };

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Runs one respond action with a pending state and an error line, then refreshes the page. */
function useRespond() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const run = (fn: () => Promise<RespondResult>, done?: () => void) => {
    if (pending) return;
    setError("");
    start(async () => {
      const result = await fn();
      if (!result.ok) return setError(result.error);
      done?.();
      router.refresh();
    });
  };
  return { pending, error, run };
}

/**
 * The Incident's action bar, one row under the header: acknowledge first while it is open (the one
 * thing someone should do next), then resolve or reopen, edit the title, and on the right the
 * Severity (it then stops changing on its own) and the assignee as compact pickers. People without `incidents.respond` see the Severity and assignee as plain
 * values. The API checks every request; this only hides what the user can't do. `assignees` is
 * null when the project's members could not be loaded.
 */
export function IncidentRespond({
  project,
  incidentRef,
  state,
  title,
  severity,
  resolveOnDeploy,
  quiet,
  assignee,
  assignees,
}: {
  project: string;
  incidentRef: number;
  state: IncidentState;
  title: string;
  severity: IncidentSeverity;
  /** Asked to resolve itself when the next deploy lands. */
  resolveOnDeploy: boolean;
  /** Its notifications are muted until its Severity rises. */
  quiet: boolean;
  assignee: Assignee | null;
  assignees: Assignee[] | null;
}) {
  const allowed = useCan("incidents.respond").allowed;
  const id = useId();
  const { pending, error, run } = useRespond();
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(title);

  if (!allowed) {
    return (
      <div className="inc-bar">
        {resolveOnDeploy ? <span className="inc-chip inc-chip--note">Resolves on the next deploy</span> : null}
        {quiet ? <span className="inc-chip inc-chip--note">Muted until it gets worse</span> : null}
        <span className="inc-bar__spacer" />
        <span className="inc-chip">
          <span className="inc-chip__label">Severity</span>
          <span className={`inc-sev inc-sev--${severity}`}>{cap(severity)}</span>
        </span>
        <span className="inc-chip">
          <span className="inc-chip__label">Assignee</span>
          {assignee?.name ?? "Unassigned"}
        </span>
      </div>
    );
  }

  const respond = (action: "acknowledge" | "resolve" | "reopen") => run(() => respondToIncident(project, incidentRef, action));
  const members = assignees ?? [];
  const known = assignee === null || members.some((m) => m.user_id === assignee.user_id);
  const saveTitle = (e: FormEvent) => {
    e.preventDefault();
    run(() => editIncidentTitle(project, incidentRef, draftTitle), () => setEditing(false));
  };

  return (
    <section className="inc-respond" aria-label="Respond">
      <div className="inc-bar">
        {state === "open" ? (
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => respond("acknowledge")} disabled={pending}>
            Acknowledge
          </button>
        ) : null}
        {state === "resolved" ? (
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => respond("reopen")} disabled={pending}>
            Reopen
          </button>
        ) : (
          <button type="button" className={`ah-btn ${state === "open" ? "ah-btn--secondary" : "ah-btn--primary"} ah-btn--sm`} onClick={() => respond("resolve")} disabled={pending}>
            Resolve
          </button>
        )}
        {state === "resolved" ? null : resolveOnDeploy ? (
          <span className="inc-chip inc-chip--note">
            Resolves on the next deploy
            <button type="button" className="inc-chip__act" onClick={() => run(() => resolveOnNextDeploy(project, incidentRef, false))} disabled={pending}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => run(() => resolveOnNextDeploy(project, incidentRef, true))} disabled={pending} title="Resolve this incident when the next deploy of its app lands">
            Resolve when the next deploy lands
          </button>
        )}
        {state === "resolved" ? (
          quiet ? <span className="inc-chip inc-chip--note">Muted until it gets worse</span> : null
        ) : quiet ? (
          <span className="inc-chip inc-chip--note">
            Muted until it gets worse
            <button type="button" className="inc-chip__act" onClick={() => run(() => muteUntilWorse(project, incidentRef, false))} disabled={pending}>
              Unmute
            </button>
          </span>
        ) : (
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => run(() => muteUntilWorse(project, incidentRef, true))} disabled={pending} title="Hold back this incident’s notifications until its severity rises">
            Mute until it gets worse
          </button>
        )}
        <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => (setDraftTitle(title), setEditing(!editing))} disabled={pending} aria-expanded={editing}>
          Edit title
        </button>
        <span className="inc-bar__spacer" />
        <span className="inc-chip inc-chip--pick">
          <label className="inc-chip__label" htmlFor={`${id}-severity`}>
            Severity
          </label>
          <select id={`${id}-severity`} className={`inc-chip__select inc-sev--${severity}`} value={severity} disabled={pending} onChange={(e) => run(() => setIncidentSeverity(project, incidentRef, e.target.value))}>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {cap(s)}
              </option>
            ))}
          </select>
        </span>
        <span className="inc-chip inc-chip--pick">
          <label className="inc-chip__label" htmlFor={`${id}-assignee`}>
            Assignee
          </label>
          <select
            id={`${id}-assignee`}
            className="inc-chip__select"
            value={assignee?.user_id ?? ""}
            disabled={pending || assignees === null}
            onChange={(e) => run(() => assignIncident(project, incidentRef, e.target.value || null))}
          >
            <option value="">Unassigned</option>
            {known || !assignee ? null : <option value={assignee.user_id}>{assignee.name}</option>}
            {members.map((m) => (
              <option key={m.user_id} value={m.user_id}>
                {m.name}
              </option>
            ))}
          </select>
        </span>
      </div>

      {editing ? (
        <form className="inc-bar inc-bar--form" onSubmit={saveTitle} aria-label="Edit title">
          <label className="ob-l" htmlFor={`${id}-title`}>
            Title
          </label>
          <div className="ob-in inc-bar__grow">
            <input id={`${id}-title`} value={draftTitle} maxLength={256} disabled={pending} onChange={(e) => setDraftTitle(e.target.value)} autoComplete="off" />
          </div>
          <button type="submit" className="ah-btn ah-btn--primary ah-btn--sm" disabled={pending || !draftTitle.trim()}>
            Save title
          </button>
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </form>
      ) : null}

      {error ? (
        <p className="os-status err" role="status" aria-live="polite">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** The comment box at the top of the Activity column, for people with `incidents.respond`. */
export function IncidentComment({ project, incidentRef }: { project: string; incidentRef: number }) {
  const allowed = useCan("incidents.respond").allowed;
  const id = useId();
  const { pending, error, run } = useRespond();
  const [comment, setComment] = useState("");
  if (!allowed) return null;
  const addComment = (e: FormEvent) => {
    e.preventDefault();
    run(() => commentOnIncident(project, incidentRef, comment), () => setComment(""));
  };
  return (
    <form className="inc-comment" onSubmit={addComment} aria-label="Add a comment">
      <label className="inc-sr" htmlFor={`${id}-comment`}>
        Comment
      </label>
      <textarea id={`${id}-comment`} className="inc-respond__text" rows={comment ? 3 : 1} maxLength={4000} value={comment} placeholder="Add a comment…" disabled={pending} onChange={(e) => setComment(e.target.value)} />
      {comment.trim() ? (
        <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending}>
          Add comment
        </button>
      ) : null}
      {error ? (
        <p className="os-status err" role="status" aria-live="polite">
          {error}
        </p>
      ) : null}
    </form>
  );
}
