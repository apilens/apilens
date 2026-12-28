"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  EXPIRED_MESSAGE,
  LOCKED_MESSAGE,
  USED_MESSAGE,
  VERIFY_NETWORK_MESSAGE,
  CODE_TTL_MINUTES,
  type EmailVerifyResult,
  countdown,
  verifyEmailCode,
  verifyErrorMessage,
  verifyRateLimitMessage,
  wrongCodeMessage,
} from "@/lib/email-verify";
import type { InvitationAccepted, InviteSignIn, User } from "@/lib/identity";
import {
  type InviteProblem,
  type InviteStateView,
  acceptOutcomeView,
  acceptPath,
  inviteAuthPath,
  invitePath,
  inviteProblem,
  isGone,
} from "@/lib/invitations";
import { joinInvite, verifyInviteCode } from "@/lib/invite-join";
import { leaveFlow } from "@/lib/leave-flow";
import { LINKS, extLink } from "@/lib/links";
import { namePath } from "@/lib/onboarding-invite";
import { checkNames } from "@/lib/sign-up-names";
import { useRetryAfter } from "@/lib/retry-after";
import { signOut } from "@/lib/sign-out";
import { accountHasName } from "@/app/(auth)/verify/actions";
import { BusyButton, GoogleButton, QuietAction } from "./auth-primitives";
import { Notice } from "../notice";
import { CodeBoxes } from "./code-boxes";
import { NameFields } from "./name-fields";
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

/** The signed-in visitor, as the invitation page needs them. */
export type InviteMe = Pick<User, "name" | "email">;

/** What the visitor's session is to this invitation, read on the server (`viewer`). */
export type InviteViewer = "invitee" | "unverified" | "other" | undefined;

/** The card's top row: the organization's mark, name and address. */
function OrgRow({ name, slug }: { name: string; slug: string }) {
  return (
    <div className="iv-org">
      <span className="cp-orgmark iv-mark" aria-hidden="true">
        {(name.trim()[0] ?? slug[0] ?? "?").toUpperCase()}
      </span>
      <span className="t">
        <b>{name}</b>
        <small>{slug}</small>
      </span>
    </div>
  );
}

/**
 * A screen of the invitation page other than the invitation itself (I7–I16): heading and lead,
 * the organization card with its status rows, one button and one quiet action. `primaryHref`
 * replaces the view's own (where accepting landed); `action` replaces both.
 */
export function InviteState({ view, user, primaryHref, action }: { view: InviteStateView; user?: InviteMe; primaryHref?: string; action?: ReactNode }) {
  const p = view.primary;
  const href = primaryHref ?? p?.href ?? "/";
  const button = p ? (
    p.secondary || href.startsWith("mailto:") ? (
      <a className={`ah-btn ${p.secondary ? "ah-btn--secondary iv-secondary" : "ah-btn--primary"} ah-btn--lg`} href={href}>
        {p.icon ? <ObIcon name={p.icon} /> : null}
        {p.label}
      </a>
    ) : (
      <button type="button" className="ah-btn ah-btn--primary ah-btn--lg" onClick={() => leaveFlow(href)}>
        {p.icon ? <ObIcon name={p.icon} /> : null}
        {p.label}
      </button>
    )
  ) : null;
  const quiet = view.quiet ? (
    <QuietAction lead={view.quiet.lead} href={view.quiet.href}>
      {view.quiet.label}
    </QuietAction>
  ) : null;
  return (
    <ObShell
      user={user}
      title={view.title}
      lead={view.lead}
      actions={
        action ??
        (button || quiet ? (
          <>
            {button}
            {quiet}
          </>
        ) : undefined)
      }
    >
      {view.org ? (
        <div className="ob-card" data-testid="invite-state-card">
          <OrgRow name={view.org.name} slug={view.org.slug} />
          {(view.rows ?? []).map((r) => (
            <div key={r.title} className={`ob-row${r.tone ? ` iv-row--${r.tone}` : ""}`}>
              <ObIcon name={r.icon} />
              <span className="t">
                <b>{r.title}</b>
                <small>{r.hint}</small>
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </ObShell>
  );
}

/** I14: identity paused lookups from this network; the button counts down, then reloads. */
export function InviteRateLimited({ retryAfter }: { retryAfter: number }) {
  const [left] = useRetryAfter(retryAfter);
  const wait = countdown(left);
  return (
    <InviteState
      view={{
        title: "Too many tries",
        lead:
          left > 0
            ? `For your safety we paused invitation lookups from this network. Try again in ${wait}.`
            : "For your safety we paused invitation lookups from this network. You can try again now.",
      }}
      action={
        <BusyButton disabled={left > 0} onClick={() => window.location.reload()}>
          {left > 0 ? `Try again in ${wait}` : "Try again"}
        </BusyButton>
      }
    />
  );
}

/** I15: the lookup failed on our side; the invitation is untouched, so trying again is safe. */
export function InviteRetry({ view }: { view: InviteStateView }) {
  return (
    <InviteState
      view={view}
      action={
        <button type="button" className="ah-btn ah-btn--primary ah-btn--lg" onClick={() => window.location.reload()}>
          <ObIcon name="redo" />
          Try again
        </button>
      }
    />
  );
}

function article(label: string): string {
  return /^[aeiou]/i.test(label) ? "an" : "a";
}

/** "… and payments-api as an Editor" (one project) or ", with access to 3 projects" (several, I3). */
function projectsClause(projects: { name: string; roleLabel: string }[]): ReactNode {
  if (projects.length === 0) return null;
  if (projects.length > 1) return <>, with access to {projects.length} projects</>;
  const only = projects[0];
  return (
    <>
      {" "}
      and <b>{only.name}</b> as {article(only.roleLabel)} <b>{only.roleLabel}</b>
    </>
  );
}

/**
 * The invitation (I1–I6): the organization, who invited you, the invited address (masked) and the
 * role. Signed out, InviteSignInStep signs in from here and joins. Signed in, Accept goes through
 * the Route Handler. A signed-in visitor with another address is told so on load (I5); one whose
 * address isn't verified yet confirms it with a code here first (I6).
 */
export function InviteLanding({
  token,
  invite,
  me,
  viewer,
  signIn = "code",
  ssoHref,
  googleHref,
}: {
  token: string;
  invite: InviteSummary;
  me?: InviteMe;
  viewer?: InviteViewer;
  /** Signed out: what this invitee has to do, as identity answered. */
  signIn?: InviteSignIn;
  ssoHref?: string;
  googleHref?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<InviteProblem | null>(viewer === "other" ? "invite_email_mismatch" : null);
  const [confirm, setConfirm] = useState(viewer === "unverified");
  const [outcome, setOutcome] = useState<{ view: InviteStateView; next: string } | null>(null);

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
      const body = (await res.json().catch(() => null)) as { ok?: boolean; next?: string; code?: string; accepted?: InvitationAccepted } | null;
      if (res.ok && body?.ok && typeof body.next === "string") {
        const view = body.accepted ? acceptOutcomeView(body.accepted) : null;
        if (view) {
          // Already a member, or a project was full: say so before going on (I7, I16). A second
          // tab accepting after the first just lands (accepting twice is harmless).
          setOutcome({ view, next: body.next });
          setBusy(false);
          return;
        }
        leaveFlow(body.next);
        return;
      }
      // The session ended in the meantime: sign in again and come back.
      if (res.status === 401 && body?.code !== "invite_email_mismatch") {
        window.location.assign(`/sign-in?${new URLSearchParams({ reason: "session_expired", next: invitePath(token) })}`);
        return;
      }
      const p = inviteProblem(body?.code);
      // The link stopped working while the page was open: the page itself explains how.
      if (isGone(p) || p === "invalid_token" || p === "invite_malformed") {
        window.location.reload();
        return;
      }
      if (p === "invite_email_unverified") {
        setConfirm(true);
        setBusy(false);
        return;
      }
      setProblem(p);
    } catch {
      setProblem("error");
    }
    setBusy(false);
  };

  if (outcome) return <InviteState view={outcome.view} user={me} primaryHref={outcome.next} />;
  if (confirm && me) return <InviteConfirm token={token} email={me.email} orgName={invite.orgName} user={me} />;

  const inviter = invite.inviterName.trim();
  const a = article(invite.roleLabel);
  const projects = invite.projects ?? [];
  const mismatch = problem === "invite_email_mismatch";
  const card = (
    <div className="ob-card">
      <OrgRow name={invite.orgName} slug={invite.orgSlug} />
      {mismatch
        ? null
        : projects.map((p) => (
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
  );

  if (mismatch) {
    // I5: signed in as another address, known on load. Signing in as the invited address keeps
    // next=/invite/{token}; staying goes home.
    return (
      <ObShell
        user={me}
        busy={busy}
        title={`Join ${invite.orgName} on APILens`}
        lead="This invitation is for a different address."
        actions={
          <>
            <BusyButton busy={busy} onClick={signInAsInvited}>
              Sign in with {invite.emailMasked}
            </BusyButton>
            {me ? <QuietAction href="/">Stay signed in as {me.email}</QuietAction> : null}
          </>
        }
      >
        <Notice tone="warn" dismissible code="invite_email_mismatch">
          It was sent to {invite.emailMasked}
          {me ? <>, but you’re signed in as {me.email}</> : null}.
        </Notice>
        {card}
      </ObShell>
    );
  }

  const title = `Join ${invite.orgName} on APILens`;
  const lead = inviter ? (
    <>
      <b>{inviter}</b> invited you to join <b>{invite.orgName}</b> as {a} <b>{invite.roleLabel}</b>
      {projectsClause(projects)}.
    </>
  ) : (
    <>
      You’re invited to join <b>{invite.orgName}</b> as {a} <b>{invite.roleLabel}</b>
      {projectsClause(projects)}.
    </>
  );
  if (!me) return <InviteSignInStep token={token} invite={invite} step={signIn} ssoHref={ssoHref} googleHref={googleHref} title={title} lead={lead} card={card} />;

  return (
    <ObShell
      user={me}
      busy={busy}
      title={title}
      lead={lead}
      actions={
        <BusyButton busy={busy} onClick={accept}>
          Accept invitation
        </BusyButton>
      }
      below={
        <>
          Signed in as <b>{me.email}</b>
        </>
      }
    >
      {problem === "error" ? <JoinFailed /> : null}
      {card}
    </ObShell>
  );
}

function JoinFailed() {
  return (
    <Notice tone="error" code="error">
      We couldn’t accept the invitation. Try again in a moment.
    </Notice>
  );
}

/**
 * The invitation signed out (Figma 657:18628). A new person whose link is fresh gives their name
 * and is in (N1); an older link adds a code to the invited address (N4), and an account that
 * exists always takes one (N7, N10). Enforced single sign-on is the only way for its domain (N9).
 */
function InviteSignInStep({
  token,
  invite,
  step,
  ssoHref,
  googleHref,
  title,
  lead,
  card,
}: {
  token: string;
  invite: InviteSummary;
  step: InviteSignIn;
  ssoHref?: string;
  googleHref?: string;
  title: string;
  lead: ReactNode;
  card: ReactNode;
}) {
  const [names, setNames] = useState({ first: "", last: "" });
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [paused, setPaused] = useRetryAfter(0);
  // The seconds before another code, once one was sent.
  const [codeSent, setCodeSent] = useState<number | null>(null);
  const firstInput = useRef<HTMLInputElement>(null);

  const isNew = step === "join" || step === "code";
  const errors = checkNames(names);

  const submit = async () => {
    if (busy || paused > 0) return;
    if (isNew && !errors.ok) {
      setChecked(true);
      if (errors.first) firstInput.current?.focus();
      return;
    }
    setBusy(true);
    setFailed(false);
    const res = await joinInvite(token, names);
    switch (res.kind) {
      case "joined":
        return leaveFlow(res.next); // stays busy until the next page replaces this one
      case "stale":
        return window.location.reload();
      case "code_sent":
        setCodeSent(res.retryAfter);
        break;
      case "rate_limited":
        setPaused(res.retryAfter);
        break;
      default:
        setFailed(true);
    }
    setBusy(false);
  };

  if (codeSent !== null) {
    return (
      <InviteCode
        title={isNew ? "Check your email" : "Welcome back"}
        lead={
          isNew
            ? `We sent a 6-digit code to the invited address. It works for ${CODE_TTL_MINUTES} minutes.`
            : `Enter the 6-digit code we sent to the invited address to join ${invite.orgName}.`
        }
        account={invite.emailMasked}
        orgName={invite.orgName}
        wait={codeSent}
        send={async () => {
          const res = await joinInvite(token, names);
          if (res.kind === "stale") window.location.reload();
          return res.kind === "code_sent" || res.kind === "rate_limited" ? res.retryAfter : null;
        }}
        verify={(code, remember) => verifyInviteCode(token, code, remember)}
        otherWay={inviteAuthPath(token, !isNew)}
      />
    );
  }

  const note =
    step === "join" ? null : step === "sso" ? (
      <>
        <b>{invite.orgName}</b> signs in with single sign-on. Next takes you there.
      </>
    ) : step === "code" ? (
      <>We’ll email a code to {invite.emailMasked} to confirm it’s you.</>
    ) : (
      <>
        {step === "existing" ? "You have an account. " : ""}We’ll email a code to {invite.emailMasked}.
      </>
    );
  const label = { join: `Join ${invite.orgName}`, code: "Continue", existing: "Accept invitation", restore: "Restore account and join", sso: "Continue with SSO" }[step];

  return (
    <ObShell
      busy={busy}
      title={title}
      lead={lead}
      actions={
        <>
          {step === "sso" ? (
            <a className="ah-btn ah-btn--primary ah-btn--lg" href={ssoHref ?? inviteAuthPath(token, true)}>
              {label}
            </a>
          ) : (
            <BusyButton type="submit" form="iv-form" busy={busy} disabled={paused > 0}>
              {busy && step === "join" ? `Joining ${invite.orgName}` : label}
            </BusyButton>
          )}
          {note ? (
            <p className="ob-note">
              <ObIcon name={step === "sso" ? "lock" : "mail"} />
              <span>{note}</span>
            </p>
          ) : null}
          {googleHref && !busy && step !== "sso" && step !== "restore" ? (
            <>
              <div className="ob-or sx-or">or</div>
              <GoogleButton href={googleHref} />
            </>
          ) : null}
        </>
      }
      below={
        isNew ? (
          <>
            By continuing you agree to the <a className="cp-link" {...extLink(LINKS.terms)}>Terms</a> and{" "}
            <a className="cp-link" {...extLink(LINKS.privacy)}>Privacy Policy</a>.
          </>
        ) : undefined
      }
    >
      {step === "restore" ? (
        <Notice tone="warn" code="account_deleting">
          Your account is scheduled for deletion. Restore it to join {invite.orgName}.
        </Notice>
      ) : null}
      {failed ? <JoinFailed /> : null}
      {paused > 0 ? (
        <Notice tone="warn" code="rate_limited">
          Too many tries. Try again in {countdown(paused)}.
        </Notice>
      ) : null}
      {card}
      <form
        id="iv-form"
        className="iv-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {isNew ? <NameFields id="iv" names={names} onChange={setNames} errors={checked ? errors : { first: null, last: null }} firstRef={firstInput} /> : null}
      </form>
    </ObShell>
  );
}

/** Asks for a sign-in code to `email`; the seconds before another may be sent, or null when refused. */
async function sendCode(email: string, next: string): Promise<number | null> {
  try {
    const res = await fetch("/api/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, intent: "signin", next }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; retry_after?: number } | null;
    if (typeof body?.retry_after === "number") return body.retry_after;
    return res.ok ? 0 : null;
  } catch {
    return null;
  }
}

/**
 * I6: the signed-in address is the invited one but isn't verified. A code goes to it on arrival;
 * entering it signs in again with the address verified, and that sign-in accepts the invitation
 * (`/api/auth/email/verify` with `next` set to the invitation) and lands in the organization.
 */
export function InviteConfirm({ token, email, orgName, user }: { token: string; email: string; orgName: string; user?: InviteMe }) {
  const next = invitePath(token);
  return (
    <InviteCode
      user={user}
      title={`Confirm ${email}`}
      lead={`${orgName}’s invitation needs a verified address. Enter the code we just sent.`}
      orgName={orgName}
      send={() => sendCode(email, next)}
      verify={(code) => verifyEmailCode({ email, code, remember: false, next })}
    />
  );
}

/** Six boxes for the code sent to the invited address; entering it signs in and joins. */
function InviteCode({
  title,
  lead,
  orgName,
  user,
  account,
  wait,
  send,
  verify: check,
  otherWay,
}: {
  title: string;
  lead: string;
  orgName: string;
  user?: InviteMe;
  /** Signed out: the invited address (masked), with "Keep me signed in". */
  account?: string;
  /** Seconds before another code may be sent; unset, the first one is sent on arrival. */
  wait?: number;
  /** Sends a code: the seconds before another, or null when it failed. */
  send: () => Promise<number | null>;
  verify: (code: string, remember: boolean) => Promise<EmailVerifyResult>;
  /** Where "Try another way" goes. */
  otherWay?: string;
}) {
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [left, startWait] = useRetryAfter(wait ?? 0);
  const sent = useRef(wait !== undefined);

  const resend = async () => {
    const seconds = await send();
    if (seconds === null) {
      setError("We couldn’t send a code. Try again in a moment.");
      return;
    }
    setError(null);
    setLocked(false);
    setCode("");
    startWait(seconds);
  };

  // One code on arrival, unless it was sent already; later ones only on request.
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    void resend();
  }, []);

  const verify = async (value: string) => {
    if (busy || locked) return;
    setBusy(true);
    setError(null);
    const r = await check(value, remember);
    switch (r.kind) {
      case "signed_in":
        // An account without a name is asked for it once, as after any other sign-in.
        leaveFlow((await accountHasName().catch(() => null)) === false ? namePath(r.next) : r.next);
        return;
      case "2fa_required":
        leaveFlow(r.next);
        return;
      case "invalid_code":
        setWrong((n) => n + 1);
        setError(wrongCodeMessage(r.attemptsLeft));
        break;
      case "code_expired":
        setError(EXPIRED_MESSAGE);
        break;
      case "code_used":
        setError(USED_MESSAGE);
        break;
      case "too_many_attempts":
        setLocked(true);
        setError(LOCKED_MESSAGE);
        break;
      case "rate_limited":
        setError(verifyRateLimitMessage(r.retryAfter));
        break;
      case "network":
        setError(VERIFY_NETWORK_MESSAGE);
        break;
      default:
        setError(verifyErrorMessage(r.code));
    }
    setBusy(false);
  };

  return (
    <ObShell
      user={user}
      busy={busy}
      account={account ? { email: account } : undefined}
      title={title}
      lead={lead}
      actions={
        <>
          <BusyButton busy={busy} disabled={code.length < 6 || locked} onClick={() => verify(code)}>
            Verify and join {orgName}
          </BusyButton>
          {left > 0 ? (
            <QuietAction lead="Didn’t get a code?">Resend in {countdown(left)}</QuietAction>
          ) : (
            <QuietAction lead="Didn’t get a code?" onClick={resend}>
              Resend code
            </QuietAction>
          )}
          {otherWay ? <QuietAction href={otherWay}>Try another way</QuietAction> : null}
        </>
      }
    >
      <CodeBoxes
        value={code}
        onChange={setCode}
        onComplete={verify}
        wrong={wrong}
        invalid={Boolean(error)}
        locked={locked}
        busy={busy}
        typeAnywhere
        label="Verification code"
        describedBy={error ? "iv-code-err" : undefined}
      />
      {error ? (
        <p id="iv-code-err" className="ob-err" role="alert">
          {error}
        </p>
      ) : null}
      {account ? (
        <label className="ob-keep">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>Keep me signed in on this device for 30 days</span>
        </label>
      ) : null}
    </ObShell>
  );
}
