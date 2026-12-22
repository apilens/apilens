"use client";

import { type ReactNode, useState } from "react";
import { type EnrollResult, confirmTwoFactor, finishRequiredSetup, startTwoFactor } from "@/app/settings/two-factor-actions";
import type { TwoFactorStatus, User } from "@/lib/identity";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import { signOut } from "@/lib/sign-out";
import type { requirementCopy } from "@/lib/two-factor-required";
import { CodeStep, EnrollKey } from "../account/authenticator-setup";
import { BackupCodesStep } from "../account/two-factor-dialog";
import { useReauth } from "../reauth-dialog";
import { BusyButton, QuietAction } from "./auth-primitives";
import { Notice } from "../notice";
import { ObShell } from "./ob";
import "../account/two-factor.css";

type Step = "intro" | "scan" | "code" | "codes";
type Enrollment = Extract<EnrollResult, { ok: true }>;

/**
 * The required two-step setup (Figma 115:4481 O1, 115:4303 R10, 117:10919–11080): why it is
 * required and by whom, then the authenticator setup one step per screen (scan, code, backup
 * codes). Finishing refreshes the session, now unrestricted, and continues to `next`. Sign out
 * is the only other way out: the session can do nothing else until a second factor exists.
 */
export function RequiredTwoFactor({
  copy,
  user,
  next,
}: {
  copy: ReturnType<typeof requirementCopy>;
  user: Pick<User, "name" | "email">;
  next: string;
}) {
  const [step, setStep] = useState<Step>("intro");
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { withReauth, dialog } = useReauth();

  const start = async () => {
    setBusy(true);
    setError(null);
    const res = await withReauth(() => startTwoFactor());
    setBusy(false);
    if (!res.ok && res.code === REAUTH_CANCELLED) return;
    if (!res.ok) {
      if (res.code === "already_enabled") return finish();
      setError(res.error);
      return;
    }
    setEnrollment(res);
    setStep("scan");
  };

  // A token issued now carries no restriction; a full navigation drops the restricted pages.
  const finish = async () => {
    setBusy(true);
    const res = await finishRequiredSetup();
    if (!res.ok) {
      setBusy(false);
      setError(res.error);
      return;
    }
    window.location.assign(next);
  };

  const leave = async () => {
    window.location.assign(await signOut());
  };

  const signOutAction = (lead?: string) => (
    <QuietAction lead={lead} onClick={leave}>
      Sign out
    </QuietAction>
  );

  let body: ReactNode;
  if (step === "intro") {
    body = (
      <ObShell
        user={user}
        title={copy.title}
        lead={copy.lead}
        busy={busy}
        actions={
          <>
            <BusyButton busy={busy} onClick={start}>
              Set up authenticator
            </BusyButton>
            {signOutAction()}
          </>
        }
      >
        <div className="tf-req">
          <svg className="tf-req__ic" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 1.75 13.25 3.5v4c0 3.1-2.2 5.6-5.25 6.75C4.95 13.1 2.75 10.6 2.75 7.5v-4z" />
          </svg>
          <div>
            <b>{copy.chip}</b>
            {copy.chipLine ? <span>{copy.chipLine}</span> : null}
          </div>
        </div>
        {error ? (
          <Notice tone="error" key={error} onDismiss={() => setError(null)}>
            {error}
          </Notice>
        ) : null}
      </ObShell>
    );
  } else if (step === "scan" && enrollment) {
    body = (
      <ObShell
        user={user}
        title="Set up two-factor sign-in"
        lead={copy.lead.replace(/ It takes about a minute\.$/, "")}
        actions={
          <>
            <BusyButton onClick={() => setStep("code")}>Next</BusyButton>
            {signOutAction("Not now?")}
          </>
        }
      >
        <div className="tf-stack">
          <p className="ob-l">Scan this QR code with your authenticator app.</p>
          <EnrollKey enrollment={enrollment} email={user.email ?? null} />
        </div>
      </ObShell>
    );
  } else if (step === "code" && enrollment) {
    body = (
      <ObShell user={user} title="Enter the code from your app" lead="Type the 6-digit code your authenticator app shows for APILens.">
        <CodeStep
          layout="page"
          lead=""
          submitLabel="Turn on"
          onBack={() => setStep("scan")}
          onClose={() => window.location.reload()}
          check={(code) => confirmTwoFactor(code, enrollment.pendingId)}
          onConfirmed={(r: { codes: string[]; status: TwoFactorStatus }) => {
            setCodes(r.codes);
            setStep("codes");
          }}
          onAlreadyOn={finish}
        />
      </ObShell>
    );
  } else if (step === "codes" && codes) {
    body = (
      <ObShell
        user={user}
        title="Save your backup codes"
        lead="If you lose your phone, sign in with one of these. Each works once, and you won’t see them again."
        busy={busy}
      >
        <BackupCodesStep layout="page" codes={codes} email={user.email ?? null} lead="" onDone={finish} doneLabel={continueLabel(copy)} />
        {error ? (
          <Notice tone="error" key={error} onDismiss={() => setError(null)}>
            {error}
          </Notice>
        ) : null}
      </ObShell>
    );
  }
  return (
    <>
      {body}
      {dialog}
    </>
  );
}

/** "Continue to Acme" when one organization asked, "Continue" otherwise. */
function continueLabel(copy: ReturnType<typeof requirementCopy>): string {
  const org = copy.chip.replace(/^Required by /, "");
  return org.includes(" and ") || org === "Your organization" ? "Continue" : `Continue to ${org}`;
}
