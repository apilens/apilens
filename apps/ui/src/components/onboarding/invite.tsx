"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";
import { type InviteProblem, acceptPath, invitePath, inviteAuthPath, inviteProblem } from "@/lib/invitations";
import { readRememberedAccount } from "@/lib/remembered-account";
import { signOut } from "@/lib/sign-out";
import { leaveFlow } from "@/lib/leave-flow";
import { ObIcon, ObShell } from "./ob";

/** What the page learnt from the public lookup, ready to show (the role and expiry as text). */
export interface InviteSummary {
  orgName: string;
  orgSlug: string;
  inviterName: string;
  emailMasked: string;
  roleLabel: string;
  expiresIn: string;
  /** The project roles accepting gives (#809), by project name; empty when none. */
  projects?: { name: string; roleLabel: string }[];
}

function InviteShell({ title, lead, children, below, busy }: { title: string; lead: ReactNode; children?: ReactNode; below?: ReactNode; busy?: boolean }) {
  return (
    <ObShell title={title} lead={lead} below={below} busy={busy}>
      {children}
    </ObShell>
  );
}

/** An invitation that cannot be used: expired, revoked or accepted, or an unknown link. */
export function InviteUnavailable({ problem }: { problem: InviteProblem }) {
  const expired = problem === "invite_expired";
  const broken = problem === "error";
  return (
    <InviteShell
      title={broken ? "We couldn’t open this invitation" : expired ? "Invitation expired" : "Invitation not found"}
      lead={
        broken
          ? "Something went wrong looking up this invitation. Try again in a moment."
          : expired
            ? "This invitation has expired, was revoked or was already used. Ask whoever invited you to send a new one."
            : "This invitation link isn’t valid. Check that you opened the whole link from the email, or ask for a new invitation."
      }
      below={
        <>
          Already a member? <Link className="cp-link" href="/sign-in">Sign in</Link>
        </>
      }
    />
  );
}

/**
 * The invitation (#337): the organization, who invited you, the invited address (masked) and the
 * role. Signed out, "Accept invitation" signs up (or signs in when this device remembers an
 * account) and comes back here; signed in, it accepts through the Route Handler.
 */
export function InviteLanding({ token, invite, signedInAs }: { token: string; invite: InviteSummary; signedInAs?: string }) {
  const [remembered, setRemembered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<InviteProblem | null>(null);

  // localStorage is only readable after hydration; until then the link signs up.
  useEffect(() => setRemembered(readRememberedAccount() !== null), []);

  const signInAsInvited = async () => {
    setBusy(true);
    await signOut();
    window.location.assign(inviteAuthPath(token, true));
  };

  const accept = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(acceptPath(token), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: "{}",
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; next?: string; code?: string } | null;
      if (res.ok && body?.ok && typeof body.next === "string") {
        leaveFlow(body.next);
        return;
      }
      // The session ended in the meantime: sign in again and come back.
      if (res.status === 401 && body?.code !== "invite_email_mismatch") {
        window.location.assign(`/sign-in?${new URLSearchParams({ next: invitePath(token) })}`);
        return;
      }
      setProblem(inviteProblem(body?.code));
    } catch {
      setProblem("error");
    }
    setBusy(false);
  };

  if (problem === "invite_expired" || problem === "invalid_token") return <InviteUnavailable problem={problem} />;

  const inviter = invite.inviterName.trim();
  const article = (label: string) => (/^[aeiou]/i.test(label) ? "an" : "a");
  const a = article(invite.roleLabel);
  const projects = invite.projects ?? [];
  const only = projects.length === 1 ? projects[0] : undefined;
  // "… and Checkout as a Viewer" when the invitation was sent from one project's Access page.
  const andProject = only ? (
    <>
      {" "}
      and <b>{only.name}</b> as {article(only.roleLabel)} <b>{only.roleLabel}</b>
    </>
  ) : null;
  const mismatch = problem === "invite_email_mismatch";
  return (
    <InviteShell
      busy={busy}
      title={`Join ${invite.orgName} on APILens`}
      lead={
        inviter ? (
          <>
            <b>{inviter}</b> invited you to join <b>{invite.orgName}</b> as {a} <b>{invite.roleLabel}</b>
            {andProject}.
          </>
        ) : (
          <>
            You’re invited to join <b>{invite.orgName}</b> as {a} <b>{invite.roleLabel}</b>
            {andProject}.
          </>
        )
      }
      below={
        signedInAs ? (
          <>
            Signed in as <b>{signedInAs}</b>
          </>
        ) : undefined
      }
    >
      <div className="ob-f">
        <div className="ob-card">
          <div className="iv-org">
            <span className="cp-orgmark iv-mark" aria-hidden="true">
              {(invite.orgName.trim()[0] ?? invite.orgSlug[0] ?? "?").toUpperCase()}
            </span>
            <span className="t">
              <b>{invite.orgName}</b>
              <small>{invite.orgSlug}</small>
            </span>
          </div>
          {projects.map((p) => (
            <div key={p.name} className="ob-row" data-testid="invite-project">
              <ObIcon name="folder" />
              <span className="t">
                <b>{p.name}</b>
                <small>Project · {p.roleLabel}</small>
              </span>
            </div>
          ))}
          <div className="ob-row">
            <ObIcon name="mail" />
            <span className="t">
              <b data-testid="invite-email">{invite.emailMasked}</b>
              <small>{invite.expiresIn}</small>
            </span>
          </div>
        </div>
      </div>

      {mismatch ? (
        <div role="alert" className="iv-go">
          <p className="ob-err">
            This invitation is for <b>{invite.emailMasked}</b>
            {signedInAs ? (
              <>
                , but you’re signed in as <b>{signedInAs}</b>
              </>
            ) : null}
            .
          </p>
          <div>
            <button type="button" className={`ah-btn ah-btn--primary au-btn-full${busy ? " is-loading" : ""}`} onClick={signInAsInvited} disabled={busy} aria-busy={busy || undefined}>
              <ObIcon name="user" />
              Sign in with {invite.emailMasked}
            </button>
          </div>
        </div>
      ) : (
        <div className="iv-go">
          {problem === "error" ? (
            <p className="ob-err" role="alert">
              We couldn’t accept the invitation. Try again in a moment.
            </p>
          ) : null}
          {signedInAs ? (
            <button type="button" className={`ah-btn ah-btn--primary au-btn-full${busy ? " is-loading" : ""}`} onClick={accept} disabled={busy} aria-busy={busy || undefined}>
              Accept invitation
            </button>
          ) : (
            <Link className="ah-btn ah-btn--primary au-btn-full" href={inviteAuthPath(token, remembered)}>
              Accept invitation
            </Link>
          )}
        </div>
      )}
    </InviteShell>
  );
}
