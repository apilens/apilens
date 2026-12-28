"use client";

// Inviting someone new to a project (#809, #753 D4). `InviteToProject` is the "Invite people"
// dialog's second step for addresses that match no organization member: the shared chip input
// (member or viewer in the organization, one per address) and the role on this project every
// invitation carries. Addresses the API refuses keep their chip with the reason next to them.
// `InvitationRow` is one pending invitation as a row of the members table (Figma 07 Members): the
// address, the role it carries and when its link expires, a Pending label, when it was sent, resend
// (once every 5 minutes, counting down) and revoke.
// Results go to the page's status line, never a toast.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useState, useTransition } from "react";
import { inviteToProject, resendProjectInvitation, revokeProjectInvitation } from "@/app/project/[project]/access/invite-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InviteInput } from "@/components/invite-input";
import { Gated } from "@/components/org-settings/controls";
import type { Invitation, InviteRole, ProjectRole } from "@/lib/identity";
import { type InviteChip, addInviteChips, inviteChipsError, inviteEntries, sendInvitesLabel } from "@/lib/invite-input";
import { expiresIn, formatDay, formatWait, inviterName, isExpired, resendWait } from "@/lib/invitations";
import { formatJoined } from "@/lib/org-members";
import { ROLE_LABELS } from "@/lib/project-access";
import { grantOn } from "@/lib/project-invite";
import { useCan } from "@/lib/permissions";
import type { Announce } from "./manage";
import { RolePicker } from "./manage";
import { useTimeZone } from "@/lib/time-zone-context";
import { orgHref } from "@/lib/routes";
import { Person } from "../settings/settings";
import "../org-settings/invitations.css";

/**
 * Someone invited from a project joins its organization at the lowest role. A Member would also be a
 * default editor of every project whose default access lets members edit -- this one included -- so
 * the project role picked here could be overridden; a Viewer never is. Organization membership
 * proper is the Team invite's business.
 */
const ORG_ROLE: InviteRole = "viewer";

export interface OrgRef {
  slug: string;
  name: string;
}

/** Why someone with `access.manage` but not `members.invite` cannot invite. */
export const INVITE_DENIED = (orgName: string) => `Only organization owners and admins can invite new people to ${orgName}.`;
const COOLDOWN = "An invitation can be emailed once every 5 minutes.";

/**
 * The invite step of "Add people": `emails` are the addresses typed in the search. `onBack`
 * returns to the member list, `onDone` closes the dialog after every address went out.
 */
export function InviteToProject({
  project,
  projectName,
  org,
  emails,
  announce,
  onBack,
  onDone,
  onPending,
}: {
  project: string;
  projectName: string;
  org: OrgRef;
  emails: string[];
  announce: Announce;
  onBack: () => void;
  onDone: () => void;
  onPending: (pending: boolean) => void;
}) {
  const router = useRouter();
  const [chips, setChips] = useState<InviteChip[]>(() => addInviteChips([], emails.join(" "), ORG_ROLE));
  const [draft, setDraft] = useState("");
  const [role, setRole] = useState<ProjectRole>("viewer");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const ids = { emails: useId(), err: useId(), help: useId() };
  // What would be sent: the chips plus the address still being typed.
  const all = addInviteChips(chips, draft, ORG_ROLE);
  const count = all.filter((c) => c.valid && !c.problem).length;

  useEffect(() => onPending(pending), [pending, onPending]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setChips(all);
    setDraft("");
    const problem = inviteChipsError(all);
    if (problem) return setError(problem);
    setError(null);
    start(async () => {
      const result = await inviteToProject(project, org.slug, inviteEntries(all), role, { org: org.name, project: projectName });
      const problems = result.problems ?? {};
      if (result.ok) {
        announce({ tone: "ok", text: result.message });
        router.refresh();
        if (Object.keys(problems).length === 0) return onDone();
      }
      // Keep the refused addresses, each with its reason, so they can be fixed or removed.
      setChips(all.filter((c) => problems[c.email]).map((c) => ({ ...c, problem: problems[c.email] })));
      setError(result.ok ? "Some addresses weren’t invited. Each one says why." : result.error);
    });
  };

  return (
    <form onSubmit={submit} noValidate>
      <div className="ob-f">
        <label className="ob-l" htmlFor={ids.emails}>
          Emails
        </label>
        <InviteInput
          id={ids.emails}
          chips={chips}
          onChange={(next) => {
            setChips(next);
            setError(null);
          }}
          draft={draft}
          onDraftChange={(d) => {
            setDraft(d);
            setError(null);
          }}
          role={ORG_ROLE}
          chipRoles={false}
          invalid={error !== null}
          describedBy={error ? `${ids.err} ${ids.help}` : ids.help}
          disabled={pending}
          autoFocus
        />
        <p className="st-help" id={ids.help}>
          Separate with commas. New people also join {org.name}, as a Viewer. The link works for 7 days.
        </p>
      </div>
      <RolePicker value={role} onChange={setRole} name="am-invite-role" disabled={pending} legend={`Role on ${projectName}`} />
      <p className="st-help">
        To make someone a full member of {org.name}, invite them from{" "}
        <Link className="cp-link" href={orgHref(org.slug, "team")}>
          Team
        </Link>
        .
      </p>
      {error ? (
        <p id={ids.err} className="ob-err" role="alert">
          {error}
        </p>
      ) : null}
      <div className="ah-dialog__foot">
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onBack} disabled={pending}>
          Back
        </button>
        <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending || all.length === 0}>
          {sendInvitesLabel(count)}
        </button>
      </div>
    </form>
  );
}

const INVITE_GATE = "Only organization owners and admins can resend or revoke invitations.";

/**
 * One pending invitation that carries a role on this project, as a row of the members table. Shown
 * to holders of `access.manage` (the API's rule for the list); resend and revoke also need
 * `members.invite`, otherwise they are disabled with the reason. `now` is the server's clock at
 * render so the first paint matches; the resend countdown then follows the browser's.
 */
export function InvitationRow({
  project,
  projectName,
  org,
  invitation: inv,
  now: renderedAt,
  announce,
}: {
  project: string;
  projectName: string;
  org: OrgRef;
  invitation: Invitation;
  now: number;
  announce: Announce;
}) {
  const invite = useCan("members.invite");
  const tz = useTimeZone();
  const router = useRouter();
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A wait the server asked for (`rate_limited`): resend allowed again at. */
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(renderedAt);
  const [pending, start] = useTransition();
  const wait = Math.max(resendWait(inv, now), retryAt - now);
  const counting = wait > 0;
  const grant = grantOn(inv, project);

  // A fresh invitation (after an action) is measured against the current time, not the last tick.
  useEffect(() => setNow(Date.now()), [inv]);
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [counting]);

  const resend = () => {
    if (pending) return;
    setBusy(true);
    start(async () => {
      const result = await resendProjectInvitation(project, org.slug, inv.id, inv.email);
      if (!result.ok && result.retryAfter) setRetryAt(Date.now() + result.retryAfter * 1000);
      setNow(Date.now());
      announce(result.ok ? { tone: "ok", text: result.message } : { tone: "err", text: result.error });
      setBusy(false);
      router.refresh();
    });
  };

  const revoke = () => {
    if (pending) return;
    start(async () => {
      const result = await revokeProjectInvitation(project, org.slug, inv.id, inv.email);
      if (result.ok || result.code === "invite_expired") {
        announce(result.ok ? { tone: "ok", text: result.message } : { tone: "err", text: result.error });
        setRevoking(false);
        setError(null);
        router.refresh();
      } else setError(result.error);
    });
  };

  const gate = invite.allowed ? ({ allowed: true } as const) : ({ allowed: false, reason: INVITE_GATE } as const);
  const sub = (
    <>
      Invited{grant ? ` as ${ROLE_LABELS[grant]}` : ""} by {inviterName(inv)} ·{" "}
      {isExpired(inv, now) ? (
        <span className="oi-expired">
          expired <time dateTime={inv.expires_at}>{formatDay(inv.expires_at, tz)}</time>
        </span>
      ) : (
        <time dateTime={inv.expires_at} title={formatDay(inv.expires_at, tz)}>
          {expiresIn(inv.expires_at, now).toLowerCase()}
        </time>
      )}
    </>
  );

  return (
    <tr>
      <th scope="row">
        <Person initials="?" muted name={inv.email} sub={sub} />
      </th>
      <td>
        <span className="ah-badge">Pending</span>
      </td>
      <td>
        <time dateTime={inv.created_at}>{formatJoined(inv.created_at, tz)}</time>
      </td>
      <td className="act">
        <Gated gate={!invite.allowed ? gate : wait > 0 ? { allowed: false, reason: COOLDOWN } : { allowed: true }}>
          {(describedBy, disabled) => (
            <button
              type="button"
              className={`ah-btn ah-btn--ghost ah-btn--sm oi-resend${busy ? " is-loading" : ""}`}
              onClick={resend}
              disabled={disabled || pending}
              aria-label={wait > 0 && invite.allowed ? `Resend invitation to ${inv.email} in ${formatWait(wait)}` : `Resend invitation to ${inv.email}`}
              aria-describedby={describedBy}
            >
              {wait > 0 && invite.allowed ? `Resend in ${formatWait(wait)}` : "Resend"}
            </button>
          )}
        </Gated>
        <Gated gate={gate}>
          {(describedBy, disabled) => (
            <button
              type="button"
              className="ah-btn ah-btn--ghost ah-btn--sm om-remove"
              onClick={() => {
                setError(null);
                setRevoking(true);
              }}
              disabled={disabled || pending}
              aria-label={`Revoke invitation to ${inv.email}`}
              aria-describedby={describedBy}
            >
              Revoke
            </button>
          )}
        </Gated>
        <ConfirmDialog
          open={revoking}
          title="Revoke invitation?"
          actionLabel="Revoke invitation"
          pending={pending}
          error={revoking ? error : null}
          onConfirm={revoke}
          onCancel={() => {
            setRevoking(false);
            setError(null);
          }}
        >
          <p>
            The link sent to {inv.email} stops working right away, and the role on {projectName} it carries is dropped. You can invite them again later.
          </p>
        </ConfirmDialog>
      </td>
    </tr>
  );
}

