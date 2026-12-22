"use client";

import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { type EnrollResult, confirmReplaceAuthenticator, confirmTwoFactor } from "@/app/settings/two-factor-actions";
import type { TwoFactorStatus } from "@/lib/identity";
import { type Cancelled, REAUTH_CANCELLED } from "@/lib/reauth";
import { useRetryAfter } from "@/lib/retry-after";
import { groupSecret, setupCodeError, twoFactorSettingsError } from "@/lib/two-factor-settings";
import { CodeBoxes } from "../onboarding/code-boxes";
import { BusyButton, QuietAction } from "../onboarding/auth-primitives";
import { Notice } from "../notice";
import { BackupCodesStep, Dialog, ErrorLine, QrCode } from "./two-factor-dialog";
import { CopyAction } from "../copy-action";

type Enrollment = { secret: string; otpauthUri: string; pendingId: string | null };
type Step = "scan" | "code" | "codes";

/** The words that differ between turning two-factor on and replacing the app (115:26657–27771). */
const COPY = {
  setup: {
    title: "Set up authenticator app",
    scanTitle: "Scan the QR code",
    scanLead: "Open your authenticator app, add an account and scan this code.",
    codeTitle: "Enter the code from your app",
    codeLead: "Type the 6-digit code your authenticator app shows for APILens.",
    submit: "Turn on",
  },
  replace: {
    title: "Replace authenticator app",
    scanTitle: "Scan with your new app",
    scanLead: "Add APILens to the authenticator app on your new phone.",
    codeTitle: "Enter the code from your new app",
    codeLead: "Type the 6-digit code the new app shows for APILens.",
    submit: "Replace",
  },
} as const;

const enrollmentOf = (r: EnrollResult): Enrollment | null => (r.ok ? { secret: r.secret, otpauthUri: r.otpauthUri, pendingId: r.pendingId } : null);

/**
 * Set up authenticator app (Figma 115:17415–24232), three steps in one dialog: Scan the QR code
 * (or type the key), Enter the code the app shows, then Save your backup codes (shown once; Done
 * waits for "I saved them"). `initial` is the answer of starting setup, already past the re-auth
 * gate; `restart` starts it again for Try again. `restarted` says an earlier setup on this page
 * was left unfinished, so the key is new (115:22530). When setup turns out to be finished
 * elsewhere already, `onAlreadyOn` closes and refreshes the card (115:23216).
 *
 * `mode="replace"` is Replace authenticator (115:26657–27771): the same Scan and Enter code steps
 * against a second secret beside the current one, which keeps working until the new app's code
 * swaps it in. Backup codes are kept, so there is no third step.
 */
export function AuthenticatorSetup({
  mode = "setup",
  initial,
  restart,
  restarted = false,
  email,
  onClose,
  onDone,
  onAlreadyOn,
}: {
  mode?: keyof typeof COPY;
  initial: EnrollResult;
  restart: () => Promise<EnrollResult | Cancelled>;
  restarted?: boolean;
  email: string | null;
  onClose: () => void;
  onDone: (s: TwoFactorStatus) => void;
  onAlreadyOn: () => void;
}) {
  const [enrollment, setEnrollment] = useState<Enrollment | null>(enrollmentOf(initial));
  const [startError, setStartError] = useState<{ code: string; text: string } | null>(initial.ok ? null : { code: initial.code, text: initial.error });
  const [fresh, setFresh] = useState(restarted);
  const [preparing, setPreparing] = useState(false);
  const [step, setStep] = useState<Step>("scan");
  const [result, setResult] = useState<{ codes: string[]; status: TwoFactorStatus } | null>(null);
  const copy = COPY[mode];

  const retry = async () => {
    if (preparing) return;
    setPreparing(true);
    const res = await restart();
    setPreparing(false);
    if (!res.ok && res.code === REAUTH_CANCELLED) return;
    // A failed start may still have replaced an earlier pending key.
    setFresh(fresh || enrollment !== null || startError !== null);
    setEnrollment(enrollmentOf(res));
    setStartError(res.ok ? null : { code: res.code, text: res.error });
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
      <Dialog title={copy.title} onClose={onClose}>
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

  if (!enrollment && (startError?.code === "already_enabled" || startError?.code === "not_enabled")) {
    return (
      <Dialog title={copy.title} onClose={onAlreadyOn}>
        <div className="tf-dialog__body">
          <Notice tone="info">{startError.text}</Notice>
        </div>
        <div className="tf-dialog__foot">
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={onAlreadyOn} autoFocus>
            Close
          </button>
        </div>
      </Dialog>
    );
  }

  if (!enrollment) {
    return (
      <Dialog title={copy.title} onClose={onClose}>
        <div className="tf-dialog__body">
          <Notice tone="error" key={startError?.text}>
            {startError?.text}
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
      <Dialog title={copy.scanTitle} onClose={onClose}>
        <ScanStep enrollment={enrollment} email={email} lead={copy.scanLead}>
          {mode === "replace" ? (
            <Notice tone="info" dismissible>
              Your current app keeps working until you confirm the new one.
            </Notice>
          ) : null}
          {fresh ? (
            <Notice tone="info" dismissible>
              This is a new key. If you added APILens to your app last time, delete that entry.
            </Notice>
          ) : null}
        </ScanStep>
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
    <Dialog title={copy.codeTitle} onClose={onClose}>
      <CodeStep
        lead={copy.codeLead}
        submitLabel={copy.submit}
        onBack={() => setStep("scan")}
        onClose={onClose}
        check={(code) => (mode === "replace" ? confirmReplaceAuthenticator(code, enrollment.pendingId) : confirmTwoFactor(code, enrollment.pendingId))}
        onConfirmed={(r) => (mode === "replace" ? onDone(r.status) : setResult(r))}
        onAlreadyOn={onAlreadyOn}
      />
    </Dialog>
  );
}

/** Step 1: the QR code, the key to type instead, and what the app will show. */
export function ScanStep({
  enrollment,
  email,
  lead,
  children,
}: {
  enrollment: { secret: string; otpauthUri: string };
  email: string | null;
  lead: string;
  children?: ReactNode;
}) {
  return (
    <div className="tf-dialog__body tf-stack">
      <p className="tf-lead">{lead}</p>
      {children}
      <EnrollKey enrollment={enrollment} email={email} />
    </div>
  );
}

/** The QR code beside the key to type instead, the account and the code format. */
export function EnrollKey({ enrollment, email }: { enrollment: { secret: string; otpauthUri: string }; email: string | null }) {
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <div className="tf-enroll">
      <QrCode uri={enrollment.otpauthUri} />
      <div className="tf-secret">
        <span className="ob-l" id="tf-secret-l">
          Can’t scan? Enter this key
        </span>
        <code aria-labelledby="tf-secret-l" data-testid="tf-secret">
          {groupSecret(enrollment.secret)}
        </code>
        <CopyAction className="ah-btn ah-btn--secondary ah-btn--sm" label="Copy key" ariaLabel="Copy key" text={() => enrollment.secret} onResult={(ok) => setCopyFailed(!ok)} />
        {copyFailed ? (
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
  );
}

type Checked = { ok: true; backupCodes?: string[]; status: TwoFactorStatus } | { ok: false; code: string; error: string; retryAfter?: number };

/** Answers the code step shows under the boxes; anything else is a notice. */
const FIELD_ERRORS = new Set(["invalid_totp", "invalid_request", "validation_failed", "rate_limited"]);

/**
 * Step 2: six boxes for the code the app shows, submitting themselves on the sixth digit, with a
 * way back to the QR code. A wrong code says so under the boxes; from the second miss on it
 * suspects an expired code and the phone's clock (115:19059). Too many attempts disable the
 * button until the wait is over (115:23534). Setup restarted in another tab (115:22871) or
 * finished elsewhere ends the step with Close only; a server error is a notice and the button
 * stays (115:23881).
 */
export function CodeStep({
  lead,
  layout = "dialog",
  submitLabel,
  onBack,
  onClose,
  check,
  onConfirmed,
  onAlreadyOn,
}: {
  lead: string;
  /** "page": the full-screen required setup's column (full-width button, no Cancel, lead in the page heading). */
  layout?: "dialog" | "page";
  submitLabel: string;
  onBack: () => void;
  onClose: () => void;
  check: (code: string) => Promise<Checked>;
  onConfirmed: (r: { codes: string[]; status: TwoFactorStatus }) => void;
  onAlreadyOn?: () => void;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "info" | "warn" | "error"; text: string; final: boolean; already?: boolean } | null>(null);
  const [clock, setClock] = useState(false);
  const [misses, setMisses] = useState(0);
  const [wrong, setWrong] = useState(0);
  const [busy, setBusy] = useState(false);
  const [wait, startWait] = useRetryAfter(0);
  const input = useRef<HTMLInputElement>(null);
  const final = notice?.final === true;

  const send = async (value: string) => {
    if (busy || final || wait > 0 || value.length !== 6) return;
    setBusy(true);
    setError(null);
    if (!notice?.final) setNotice(null);
    const res = await check(value);
    setBusy(false);
    if (res.ok) {
      onConfirmed({ codes: res.backupCodes ?? [], status: res.status });
      return;
    }
    switch (res.code) {
      case "pending_replaced":
        setNotice({ tone: "warn", text: twoFactorSettingsError(res.code), final: true });
        return;
      case "already_enabled":
      case "not_enabled":
        setNotice({ tone: "info", text: twoFactorSettingsError(res.code), final: true, already: true });
        return;
    }
    if (!FIELD_ERRORS.has(res.code)) {
      setNotice({ tone: "error", text: twoFactorSettingsError(res.code), final: false });
      return;
    }
    if (res.code === "rate_limited") startWait(res.retryAfter ?? 60);
    if (res.code === "invalid_totp") {
      const n = misses + 1;
      const e = setupCodeError(res.code, n);
      setMisses(n);
      setClock(e.clock);
      setError(e.text);
      setWrong((w) => w + 1);
      return;
    }
    setError(twoFactorSettingsError(res.code));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(code);
  };

  return (
    <form onSubmit={submit} noValidate>
      <div className={layout === "page" ? "tf-stack" : "tf-dialog__body tf-stack"}>
        {layout === "page" ? null : <p className="tf-lead">{lead}</p>}
        <CodeBoxes
          value={code}
          onChange={(v) => {
            setCode(v);
            if (v) setError(null);
          }}
          onComplete={(v) => void send(v)}
          wrong={wrong}
          invalid={error !== null || final}
          locked={final}
          busy={busy}
          typeAnywhere={false}
          inputRef={input}
          describedBy={error ? "tf-code-err" : undefined}
        />
        <ErrorLine id="tf-code-err" text={error} />
        {clock && !notice ? (
          <Notice tone="info" onDismiss={() => setClock(false)}>
            Still not working? Your phone’s clock may be off. Turn on automatic date and time, then try a new code.
          </Notice>
        ) : null}
        {notice ? (
          <Notice tone={notice.tone} key={notice.text} onDismiss={notice.final ? undefined : () => setNotice(null)}>
            {notice.text}
          </Notice>
        ) : null}
        {final || notice || layout === "page" ? null : <QuietAction onClick={onBack}>Back to the QR code</QuietAction>}
      </div>
      {layout === "page" ? (
        <div className="sx-actions">
          {final ? (
            <BusyButton onClick={notice?.already && onAlreadyOn ? onAlreadyOn : onClose}>Continue</BusyButton>
          ) : (
            <>
              <BusyButton type="submit" busy={busy} disabled={code.length !== 6 || wait > 0}>
                {submitLabel}
              </BusyButton>
              <QuietAction onClick={onBack}>Back to the QR code</QuietAction>
            </>
          )}
        </div>
      ) : (
      <div className="tf-dialog__foot">
        {final ? (
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={notice?.already && onAlreadyOn ? onAlreadyOn : onClose} autoFocus>
            Close
          </button>
        ) : (
          <>
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className={`ah-btn ah-btn--primary ah-btn--sm${busy ? " is-loading" : ""}`}
              disabled={code.length !== 6 || busy || wait > 0}
            >
              {submitLabel}
            </button>
          </>
        )}
      </div>
      )}
    </form>
  );
}
