"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState, useTransition } from "react";
import { assignIncident, commentOnIncident, editIncidentTitle, respondToIncident, setIncidentSeverity, type RespondResult } from "@/app/project/[project]/incidents/[ref]/actions";
import type { IncidentSeverity, IncidentState } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import "../org-settings/org-settings.css";
import "./incidents.css";

const SEVERITIES: IncidentSeverity[] = ["critical", "high", "medium", "low"];

type Assignee = { user_id: string; name: string };

/**
 * What a person with `incidents.respond` does on an Incident: acknowledge, resolve or reopen it,
 * assign one project member, set the Severity (it then stops changing on its own), comment and edit the title. Everyone else sees nothing here. The API
 * checks every request; this only hides what the user can't do. `assignees` is null when the
 * project's members could not be loaded.
 */
export function IncidentRespond({
  project,
  incidentRef,
  state,
  title,
  severity,
  assignee,
  assignees,
}: {
  project: string;
  incidentRef: number;
  state: IncidentState;
  title: string;
  severity: IncidentSeverity;
  assignee: Assignee | null;
  assignees: Assignee[] | null;
}) {
  const allowed = useCan("incidents.respond").allowed;
  const router = useRouter();
  const id = useId();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(title);
  const [comment, setComment] = useState("");
  if (!allowed) return null;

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
  const respond = (action: "acknowledge" | "resolve" | "reopen") => run(() => respondToIncident(project, incidentRef, action));
  const members = assignees ?? [];
  const known = assignee === null || members.some((m) => m.user_id === assignee.user_id);

  const saveTitle = (e: FormEvent) => {
    e.preventDefault();
    run(() => editIncidentTitle(project, incidentRef, draftTitle), () => setEditing(false));
  };
  const addComment = (e: FormEvent) => {
    e.preventDefault();
    run(() => commentOnIncident(project, incidentRef, comment), () => setComment(""));
  };

  return (
    <section className="inc-respond" aria-label="Respond">
      <div className="inc-respond__row">
        {state === "open" ? (
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => respond("acknowledge")} disabled={pending}>
            Acknowledge
          </button>
        ) : null}
        {state === "resolved" ? (
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => respond("reopen")} disabled={pending}>
            Reopen
          </button>
        ) : (
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => respond("resolve")} disabled={pending}>
            Resolve
          </button>
        )}
        <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => (setDraftTitle(title), setEditing(!editing))} disabled={pending}>
          Edit title
        </button>
        <div className="inc-respond__assign">
          <label className="ob-l" htmlFor={`${id}-assignee`}>
            Assignee
          </label>
          <select
            id={`${id}-assignee`}
            className="om-select"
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
        </div>
        <div className="inc-respond__assign">
          <label className="ob-l" htmlFor={`${id}-severity`}>
            Severity
          </label>
          <select
            id={`${id}-severity`}
            className="om-select"
            value={severity}
            disabled={pending}
            onChange={(e) => run(() => setIncidentSeverity(project, incidentRef, e.target.value))}
          >
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s.charAt(0).toUpperCase() + s.slice(1)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {editing ? (
        <form className="inc-respond__row" onSubmit={saveTitle} aria-label="Edit title">
          <label className="ob-l" htmlFor={`${id}-title`}>
            Title
          </label>
          <div className="ob-in">
            <input id={`${id}-title`} value={draftTitle} maxLength={256} disabled={pending} onChange={(e) => setDraftTitle(e.target.value)} autoComplete="off" />
          </div>
          <button type="submit" className="ah-btn ah-btn--primary ah-btn--sm" disabled={pending || !draftTitle.trim()}>
            Save title
          </button>
        </form>
      ) : null}

      <form className="inc-respond__comment" onSubmit={addComment} aria-label="Add a comment">
        <label className="ob-l" htmlFor={`${id}-comment`}>
          Comment
        </label>
        <textarea id={`${id}-comment`} className="inc-respond__text" rows={2} maxLength={4000} value={comment} disabled={pending} onChange={(e) => setComment(e.target.value)} />
        <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending || !comment.trim()}>
          Add comment
        </button>
      </form>

      <p className="os-status err" role="status" aria-live="polite">
        {error}
      </p>
    </section>
  );
}
