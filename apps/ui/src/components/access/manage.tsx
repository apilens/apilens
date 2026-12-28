"use client";

// Changing access on Access › Members (#807, Figma 07 Members): "Invite people" (organization
// members without a direct role, searched and multi-selected, one role for all of them; an address
// that matches nobody goes on to the invite step, #809), the role select in each row, and the row
// menu's "Remove from project". The dialog says what the person keeps through the organization or
// the project default. Holders of `access.manage` use them; everyone else sees the role as a label
// and the page's read-only note. Org owners and admins show an Admin label with the reason.
// Sensitive (D12): a `reauth_required` answer opens the re-authentication dialog and retries once.
// Results go to the page's status line, never a toast.
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useId, useRef, useState, useTransition } from "react";
import { addProjectMembers, changeProjectRole, removeProjectMember } from "@/app/project/[project]/access/actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/dialog";
import { Gated } from "@/components/org-settings/controls";
import { RowMenu } from "@/components/row-menu";
import { useReauth } from "@/components/reauth-dialog";
import { type Candidate, MAX_ADD, changeConsequence, personName, removeConsequence, removedMessage } from "@/lib/access-changes";
import type { AccessMember, ProjectRole } from "@/lib/identity";
import { matchesQuery } from "@/lib/list-search";
import type { Gate } from "@/lib/org-members";
import { inviteSuggestions } from "@/lib/project-invite";
import { useCan } from "@/lib/permissions";
import { PROJECT_ROLES, ROLE_DESCRIPTIONS, ROLE_LABELS, memberChange } from "@/lib/project-access";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import { Avatar } from "../settings/settings";
import { INVITE_DENIED, InviteToProject, type OrgRef } from "./invite";
import "../org-settings/members.css";
import "./manage.css";

export type Announce = (status: { tone: "ok" | "err"; text: string }) => void;

const gateOf = (allowed: boolean, reason: string | undefined): Gate => (allowed ? { allowed: true } : { allowed: false, reason: reason ?? "You can’t change this." });

/** The role field of a dialog: a select, and the picked role's one line under it (ROLE_DESCRIPTIONS). */
export function RolePicker({ value, onChange, name, disabled, legend = "Role" }: { value: ProjectRole; onChange: (r: ProjectRole) => void; name: string; disabled: boolean; legend?: string }) {
  const id = useId();
  return (
    <div className="ob-f">
      <label className="ob-l" htmlFor={id}>
        {legend}
      </label>
      <span className="st-input">
        <select id={id} name={name} value={value} disabled={disabled} aria-describedby={`${id}-help`} onChange={(e) => onChange(e.target.value as ProjectRole)}>
          {PROJECT_ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
            </option>
          ))}
        </select>
      </span>
      <p className="st-help" id={`${id}-help`}>
        {ROLE_DESCRIPTIONS[value]}
      </p>
    </div>
  );
}

/**
 * "Invite people": the page's primary button and its dialog (`trigger`, `dialog`), and `open` for a
 * second button (the empty state's). `candidates` is null when the organization's members could not
 * be loaded. An address typed in the search that matches none of them offers "Invite to <org> and
 * this project" (#809), which needs `members.invite` too.
 */
export function useAddPeople({ project, projectName, org, candidates, announce }: { project: string; projectName: string; org: OrgRef; candidates: Candidate[] | null; announce: Announce }): {
  trigger: ReactNode;
  open: (() => void) | null;
  dialog: ReactNode;
} {
  const can = useCan("access.manage");
  const canInvite = useCan("members.invite");
  const [inviting, setInviting] = useState<string[] | null>(null);
  const [invitePending, setInvitePending] = useState(false);
  const router = useRouter();
  const button = useRef<HTMLButtonElement>(null);
  const [isOpen, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [role, setRole] = useState<ProjectRole>("viewer");
  const [error, setError] = useState<string | null>(null);
  // Only while the save runs, not while the page refreshes after it: reopening the dialog then
  // must work (and Escape close it) at once.
  const [pending, setPending] = useState(false);
  const [, start] = useTransition();
  const { withReauth, dialog: reauthDialog } = useReauth();
  const ids = { search: useId(), err: useId(), list: useId(), help: useId() };

  const close = () => {
    setOpen(false);
    setInviting(null);
    setQuery("");
    setPicked([]);
    setRole("viewer");
    setError(null);
  };
  const shown = (candidates ?? []).filter((c) => matchesQuery(query, [c.name, c.email]));
  const suggested = inviteSuggestions(query, candidates ?? []);
  const inviteGate = gateOf(can.allowed && canInvite.allowed, INVITE_DENIED(org.name));
  const toggle = (id: string) => {
    setError(null);
    setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const people = (candidates ?? []).filter((c) => picked.includes(c.user_id)).map((c) => ({ userId: c.user_id, name: personName(c) }));
    if (people.length === 0) {
      setError("Choose at least one person.");
      return;
    }
    if (people.length > MAX_ADD) {
      setError(`Add at most ${MAX_ADD} people at a time.`);
      return;
    }
    setPending(true);
    start(async () => {
      const result = await withReauth(() => addProjectMembers(project, people, role, projectName));
      setPending(false);
      if (result.ok) {
        announce({ tone: "ok", text: result.message });
        close();
        router.refresh();
      } else if (result.code !== REAUTH_CANCELLED) setError(result.error);
    });
  };

  const count = picked.length;
  const trigger = (
    <Gated gate={gateOf(can.allowed, "Only project admins can invite people.")}>
      {(describedBy, disabled) => (
        <button ref={button} type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => setOpen(true)} disabled={disabled} aria-describedby={describedBy}>
          Invite people
        </button>
      )}
    </Gated>
  );
  const dialog = (
    <>
      <Dialog className="am-dialog" open={isOpen} title={inviting ? `Invite to ${org.name} and ${projectName}` : `Invite to ${projectName}`} onClose={close} locked={pending || invitePending} returnFocus={button}>
        {inviting ? (
          <InviteToProject project={project} projectName={projectName} org={org} emails={inviting} announce={announce} onBack={() => setInviting(null)} onDone={close} onPending={setInvitePending} />
        ) : candidates === null ? (
          <>
            <p className="ah-dialog__p" role="alert">
              Couldn’t load the organization’s members. Reload the page to try again.
            </p>
            <div className="ah-dialog__foot">
              <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={close} autoFocus>
                Close
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={submit} noValidate>
            <p className="ah-dialog__p">Give people in {org.name} a role on {projectName}. Their highest role from any source applies.</p>
            <div className="ob-f">
              <label className="ob-l" htmlFor={ids.search}>
                People in {org.name}
              </label>
              <span className="st-input">
                <input
                  id={ids.search}
                  type="search"
                  value={query}
                  placeholder="Name or email"
                  autoComplete="off"
                  spellCheck={false}
                  aria-controls={ids.list}
                  aria-describedby={ids.help}
                  onChange={(e) => setQuery(e.target.value)}
                  autoFocus
                />
              </span>
              <p className="st-help" id={ids.help}>
                Someone new? Type their email. New people also join {org.name}.
              </p>
            </div>
            <fieldset className="am-pick" disabled={pending} aria-describedby={error ? ids.err : undefined}>
              <legend className="ob-l">
                Selected <small>{count === 0 ? "nobody yet" : count}</small>
              </legend>
              <ul className="am-pick__list" id={ids.list}>
                {shown.map((c) => (
                  <li key={c.user_id}>
                    <label className={`am-pick__row${picked.includes(c.user_id) ? " on" : ""}`}>
                      <input type="checkbox" checked={picked.includes(c.user_id)} onChange={() => toggle(c.user_id)} />
                      <Avatar initials={c.initials} seed={c.user_id} />
                      <span className="st-person__t">
                        <span className="st-person__n">{personName(c)}</span>
                        {c.name && c.name !== c.email ? <span className="st-person__s">{c.email}</span> : null}
                      </span>
                    </label>
                  </li>
                ))}
                {candidates.length === 0 && !query.trim() ? (
                  <li className="am-pick__none">Everyone in {org.name} already has a role on {projectName}, or is an organization owner or admin.</li>
                ) : shown.length === 0 ? (
                  <li className="am-pick__none">Nobody in {org.name} matches “{query.trim()}”.</li>
                ) : null}
              </ul>
            </fieldset>
            {suggested.length > 0 ? (
              <div className="am-invite-opt">
                <Gated gate={inviteGate}>
                  {(describedBy, disabled) => (
                    <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => setInviting(suggested)} disabled={disabled || pending} aria-describedby={describedBy}>
                      Invite {suggested.length === 1 ? suggested[0] : `${suggested.length} people`} to {org.name} and this project
                    </button>
                  )}
                </Gated>
              </div>
            ) : null}
            <RolePicker value={role} onChange={setRole} name="am-add-role" disabled={pending} />
            {error ? (
              <p id={ids.err} className="ob-err" role="alert">
                {error}
              </p>
            ) : null}
            <div className="ah-dialog__foot">
              <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={close} disabled={pending}>
                Cancel
              </button>
              <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
                {count > 1 ? `Add ${count} people` : "Add person"}
              </button>
            </div>
          </form>
        )}
      </Dialog>
      {reauthDialog}
    </>
  );
  return { trigger, open: can.allowed ? () => setOpen(true) : null, dialog };
}

/**
 * A row's Role cell: a select for someone whose role can change here (saved on change), otherwise
 * the role as a label: Admin for organization owners and admins, with the reason on hover.
 */
export function RoleCell({ project, projectName, member, announce }: { project: string; projectName: string; member: AccessMember; announce: Announce }) {
  const can = useCan("access.manage");
  const change = memberChange(member, can.allowed);
  const router = useRouter();
  const initial = member.direct_role ?? member.effective_role;
  const [role, setRole] = useState<ProjectRole>(initial);
  const [pending, start] = useTransition();
  const { withReauth, dialog: reauthDialog } = useReauth();
  const name = personName(member);

  if (!change.changeRole) {
    return (
      <span className={`ah-badge ah-badge--${member.effective_role}`} title={change.reason}>
        {ROLE_LABELS[member.effective_role]}
      </span>
    );
  }

  const save = (next: ProjectRole) => {
    if (pending || next === role) return;
    const before = role;
    setRole(next);
    start(async () => {
      const result = await withReauth(() => changeProjectRole(project, member.user_id, next, name, projectName));
      if (result.ok) {
        const consequence = changeConsequence(member, next);
        announce({ tone: "ok", text: consequence ? `${result.message} ${consequence}` : result.message });
        router.refresh();
        return;
      }
      setRole(before);
      if (result.code !== REAUTH_CANCELLED) announce({ tone: "err", text: result.error });
    });
  };

  return (
    <>
      <span className="st-input st-input--select">
        <select aria-label={`Role of ${name}`} value={role} disabled={pending} onChange={(e) => save(e.target.value as ProjectRole)}>
          {PROJECT_ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
            </option>
          ))}
        </select>
      </span>
      {reauthDialog}
    </>
  );
}

/** A row's ⋯ menu: "Remove from project", for someone with a role of their own here. */
export function MemberActions({ project, projectName, orgName, member, announce }: { project: string; projectName: string; orgName: string; member: AccessMember; announce: Announce }) {
  const can = useCan("access.manage");
  const change = memberChange(member, can.allowed);
  const router = useRouter();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const { withReauth, dialog: reauthDialog } = useReauth();
  const name = personName(member);

  if (!change.remove) return null;

  const remove = () => {
    if (pending) return;
    start(async () => {
      const result = await withReauth(() => removeProjectMember(project, member.user_id, removedMessage(member, projectName)));
      if (result.ok) {
        announce({ tone: "ok", text: result.message });
        setRemoving(false);
        router.refresh();
      } else if (result.code !== REAUTH_CANCELLED) setError(result.error);
    });
  };

  return (
    <>
      <RowMenu
        label={`Change access for ${name}`}
        disabled={pending}
        actions={[
          {
            label: "Remove from project",
            danger: true,
            onSelect: () => {
              setError(null);
              setRemoving(true);
            },
          },
        ]}
      />
      <ConfirmDialog
        open={removing}
        title={`Remove ${name}?`}
        actionLabel="Remove"
        pending={pending}
        error={removing ? error : null}
        onConfirm={remove}
        onCancel={() => {
          setRemoving(false);
          setError(null);
        }}
      >
        <p>
          Their own role on {projectName} goes right away. They stay in {orgName}.
        </p>
        <p>{removeConsequence(member, projectName)}</p>
      </ConfirmDialog>
      {reauthDialog}
    </>
  );
}
