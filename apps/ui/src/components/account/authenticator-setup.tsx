"use client";

import { type FormEvent, useRef, useState } from "react";
import { type EnrollResult, confirmTwoFactor } from "@/app/settings/two-factor-actions";
import type { TwoFactorStatus } from "@/lib/identity";
import { type Cancelled, REAUTH_CANCELLED } from "@/lib/reauth";
import { groupSecret, twoFactorSettingsError } from "@/lib/two-factor-settings";
import { CodeBoxes } from "../onboarding/code-boxes";
import { Notice, QuietAction } from "../onboarding/auth-primitives";
import { BackupCodesStep, Dialog, ErrorLine, QrCode, useCopy } from "./two-factor-dialog";

type Enrollment = { secret: string; otpauthUri: string; pendingId: string | null };
type Step = "scan" | "code" | "codes";

const enrollmentOf = (r: EnrollResult): Enrollment | null => (r.ok ? { secret: r.secret, otpauthUri: r.otpauthUri, pendingId: r.pendingId } : null);

/**
 * Set up authenticator app (Figma 115:17415–20525), three steps in one dialog: Scan the QR code
 * (or type the key), Enter the code the app shows, then Save your backup codes (shown once; Done
 * waits for "I saved them"). `initial` is the answer of starting setup, already past the re-auth
 * gate; `restart` starts it again for Try again.
 */
export function AuthenticatorSetup({
  initial,
  restart,
  email,
  onClose,
  onDone,
}: {
  initial: EnrollResult;
  restart: () => Promise<EnrollResult | Cancelled>;
  email: string | null;
  onClose: () => void;
  onDone: (s: TwoFactorStatus) => void;
}) {
  const [enrollment, setEnrollment] = useState<Enrollment | null>(enrollmentOf(initial));
  const [startError, setStartError] = useState<string | null>(initial.ok ? null : initial.error);
  const [preparing, setPreparing] = useState(false);
  const [step, setStep] = useState<Step>("scan");
  const [result, setResult] = useState<{ codes: string[]; status: TwoFactorStatus } | null>(null);

  const retry = async () => {
    if (preparing) return;
    setPreparing(true);
    const res = await restart();
    setPreparing(false);
    if (!res.ok && res.code === REAUTH_CANCELLED) return;
    setEnrollment(enrollmentOf(res));
    setStartError(res.ok ? null : res.error);
    setStep("scan");
  };

  if (result) {
    return (
      <Dialog title="Save your backup codes" onClose={onClose} locked>
        <BackupCodesStep
          codes={result.codes}
          email={email}
          lead="Two-factor authentication is on. If you lose your phone, sign in with one of these codes instead."
          onDone={() => onDone(result.status)}
        />
      </Dialog>
    );
  }

  if (preparing || (!enrollment && !startError)) {
    return (
      <Dialog title="Set up authenticator app" onClose={onClose}>
        <div className="tf-dialog__body tf-loading" aria-busy="true">
          <span className="tf-spin" aria-hidden="true" />
          Preparing your QR code…
        </div>
        <div className="tf-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
            Cancel
          </button>
        </div>
      </Dialog>
    );
  }

  if (!enrollment) {
    return (
      <Dialog title="Set up authenticator app" onClose={onClose}>
        <div className="tf-dialog__body">
          <Notice tone="error" key={startError}>
            {startError}
          </Notice>
        </div>
        <div className="tf-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={retry}>
            Try again
          </button>
        </div>
      </Dialog>
    );
  }

  if (step === "scan") {
    return (
      <Dialog title="Scan the QR code" onClose={onClose}>
        <ScanStep enrollment={enrollment} email={email} />
        <div className="tf-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => setStep("code")} autoFocus>
            Next
          </button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title="Enter the code from your app" onClose={onClose}>
      <CodeStep
        submitLabel="Turn on"
        onBack={() => setStep("scan")}
        onClose={onClose}
        check={(code) => confirmTwoFactor(code, enrollment.pendingId)}
        onConfirmed={(r) => setResult(r)}
      />
    </Dialog>
  );
}

/** Step 1: the QR code, the key to type instead, and what the app will show. */
export function ScanStep({ enrollment, email, children }: { enrollment: { secret: string; otpauthUri: string }; email: string | null; children?: React.ReactNode }) {
  const [copied, copy] = useCopy();
  return (
    <div className="tf-dialog__body tf-stack">
      <p className="tf-lead">Open your authenticator app, add an account and scan this code.</p>
      {children}
      <div className="tf-enroll">
        <QrCode uri={enrollment.otpauthUri} />
        <div className="tf-secret">
          <span className="ob-l" id="tf-secret-l">
            Can’t scan? Enter this key
          </span>
          <code aria-labelledby="tf-secret-l" data-testid="tf-secret">
            {groupSecret(enrollment.secret)}
          </code>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => copy("secret", enrollment.secret)}>
            {copied === "secret" ? "Copied" : "Copy key"}
          </button>
          {copied === "secret:failed" ? (
            <p className="ob-err" role="alert">
              Couldn’t copy. Select the key and copy it yourself.
            </p>
          ) : null}
          <p className="tf-acct">
            APILens{email ? ` · ${email}` : ""}
            <br />
            Time-based, 6 digits, new code every 30 seconds
          </p>
        </div>
      </div>
    </div>
  );
}

type Checked = { ok: true; backupCodes?: string[]; status: TwoFactorStatus } | { ok: false; code: string; error: string; retryAfter?: number };

/**
 * Step 2: six boxes for the code the app shows, submitting themselves on the sixth digit, with a
 * way back to the QR code.
 */
export function CodeStep({
  submitLabel,
  onBack,
  onClose,
  check,
  onConfirmed,
}: {
  submitLabel: string;
  onBack: () => void;
  onClose: () => void;
  check: (code: string) => Promise<Checked>;
  onConfirmed: (r: { codes: string[]; status: TwoFactorStatus }) => void;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [wrong, setWrong] = useState(0);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const send = async (value: string) => {
    if (busy || value.length !== 6) return;
    setBusy(true);
    setError(null);
    const res = await check(value);
    setBusy(false);
    if (res.ok) {
      onConfirmed({ codes: res.backupCodes ?? [], status: res.status });
      return;
    }
    setError(twoFactorSettingsError(res.code));
    if (res.code === "invalid_totp") setWrong((n) => n + 1);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(code);
  };

  return (
    <form onSubmit={submit} noValidate>
      <div className="tf-dialog__body tf-stack">
        <p className="tf-lead">Type the 6-digit code your authenticator app shows for APILens.</p>
        <CodeBoxes
          value={code}
          onChange={(v) => {
            setCode(v);
            if (v) setError(null);
          }}
          onComplete={(v) => void send(v)}
          wrong={wrong}
          invalid={error !== null}
          busy={busy}
          typeAnywhere={false}
          inputRef={input}
          describedBy={error ? "tf-code-err" : undefined}
        />
        <ErrorLine id="tf-code-err" text={error} />
        <QuietAction onClick={onBack}>Back to the QR code</QuietAction>
      </div>
      <div className="tf-dialog__foot">
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${busy ? " is-loading" : ""}`} disabled={code.length !== 6 || busy}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
