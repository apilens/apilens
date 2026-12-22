"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { passkeysSupported, signInWithPasskey } from "@/lib/auth/passkeys";
import { clearPending, settlePending } from "@/lib/last-signin";
import { SECURITY_SETTINGS_PATH } from "@/lib/passkey-settings";
import { backupCodesLeft } from "@/lib/two-factor-settings";
import { RECOVERY_PATH } from "@/lib/recovery-client";
import { leaveFlow } from "@/lib/leave-flow";
import {
  CLOCK_HINT_MESSAGE,
  MAX_TWO_FACTOR_ATTEMPTS,
  TWO_FACTOR_NETWORK_MESSAGE,
  TWO_FACTOR_PASSKEY_PATH,
  type PendingRecovery,
  type TwoFactorHint,
  type TwoFactorProof,
  backupCodesReminder,
  checkTwoFactor,
  cleanBackupCode,
  exchangeTwoFactor,
  isBackupCode,
  lastAttemptMessage,
  recoveryPendingMessage,
  signInAgainPath,
  spentBackupCodeMessage,
  startOverPath,
  twoFactorErrorMessage,
  twoFactorHint,
  passkeyRetryable,
  twoFactorPasskeyMessage,
  usedTwoFactorMessage,
  wrongTwoFactorMessage,
} from "@/lib/two-factor";
import { BusyButton, QuietAction } from "./auth-primitives";
import { Notice } from "../notice";
import { CodeBoxes } from "./code-boxes";
import { ObIcon, ObShell, ObWay, ObWays } from "./ob";

type Mode = "totp" | "backup";

type Problem =
  | { kind: "invalid_code"; left: number }
  | { kind: "code_used"; left: number }
  | { kind: "backup_code_used"; left: number }
  | { kind: "network" }
  | { kind: "error"; code: string };

/** Refusals that spent an attempt: the answer shakes and is not sent again as it is. */
const REFUSED = new Set<Problem["kind"]>(["invalid_code", "code_used", "backup_code_used"]);

/** "Use a passkey" (P1–P3): the browser's prompt is up, or it ended without signing in (by code). */
type PasskeyState = { kind: "waiting" } | { kind: "failed"; code: string };

/** Signed in with a backup code and running low (W5) or out (W6): said once, before landing. */
type Reminder = { kind: "low" | "none"; left: number; next: string };

/**
 * The two-factor step (#320): a sign-in (email code, magic link, Google/GitHub, SSO) answered
 * `2fa_required` and parked its pre-auth token in an httpOnly cookie. This page asks for the
 * 6-digit code from the authenticator app (or, toggled, a `xxxx-xxxx` backup code) and posts it to
 * `/api/auth/2fa/exchange`, which reads the token from that cookie. Identity allows five wrong
 * answers per pending sign-in; the fifth, or a pending sign-in that has expired, goes back to
 * sign-in with a notice. "Try another way" offers a backup code, a passkey (a full sign-in of its
 * own, which ends the pending one), account recovery and starting over.
 *
 * Before the last attempt a warning points at backup codes (T4); two wrong authenticator codes in
 * a row suggest the phone's clock is off (T5). On load it asks whether the pending sign-in can
 * still finish, and once it has timed out (on load, or while the page sits open) it says so
 * instead of showing a form that can only fail (T11).
 */
export function TwoFactor({ next: asked }: { next?: string | null }) {
  const router = useRouter();
  const totpInput = useRef<HTMLInputElement>(null);
  const backupInput = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<Mode>("totp");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState("");
  const [sending, setSending] = useState(false);
  /** Wrong answers so far: drives the boxes' shake. */
  const [wrong, setWrong] = useState(0);
  /** What identity still allows for this pending sign-in. */
  const [left, setLeft] = useState(MAX_TWO_FACTOR_ATTEMPTS);
  /** Wrong authenticator codes in a row (a backup code or any other answer breaks the run). */
  const [streak, setStreak] = useState(0);
  /** The notice the person closed; it stays closed until a different one is due. */
  const [dismissed, setDismissed] = useState<TwoFactorHint | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [ways, setWays] = useState(false);
  const [passkey, setPasskey] = useState<PasskeyState | null>(null);
  const [reminder, setReminder] = useState<Reminder | null>(null);
  // Read after mount: the server render cannot know, and the list must not jump after hydration.
  const [canPasskey, setCanPasskey] = useState(false);
  useEffect(() => setCanPasskey(passkeysSupported()), []);
  /** Whether the pending sign-in can still finish: being checked, yes, or timed out. */
  const [phase, setPhase] = useState<"checking" | "active" | "expired">("checking");
  /** "Trust this browser for 30 days" (T12): offered only when policy allows it. */
  const [trustAllowed, setTrustAllowed] = useState(false);
  const [trust, setTrust] = useState(false);
  /** R5: a recovery this person already asked for; two-factor stays fully on meanwhile. */
  const [recovery, setRecovery] = useState<PendingRecovery | null>(null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void checkTwoFactor().then((status) => {
      if (!live) return;
      if (status.kind === "expired") {
        clearPending();
        setPhase("expired");
        return;
      }
      if (status.kind === "signed_in") {
        // A trusted browser: no second step this time. Stay busy until the next page loads.
        settlePending();
        leaveFlow(status.next);
        return;
      }
      setPhase("active");
      if (status.kind === "active") {
        setLeft(status.attemptsLeft);
        setTrustAllowed(status.trustAllowed);
        setRecovery(status.recovery ?? null);
        // The form goes dead when the pending sign-in does.
        if (status.expiresIn > 0) timer = setTimeout(() => setPhase("expired"), status.expiresIn * 1000);
      }
    });
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const usingBackup = mode === "backup";
  // A wrong code stays in the boxes while they shake; it is not ready to send again.
  const refused = problem ? REFUSED.has(problem.kind) : false;
  const ready = phase === "active" && !sending && !refused && (usingBackup ? isBackupCode(backup) : code.length === 6);

  const submit = async (proof?: TwoFactorProof) => {
    const body: TwoFactorProof | null =
      proof ?? (usingBackup ? (isBackupCode(backup) ? { backup_code: backup } : null) : code.length === 6 ? { code } : null);
    if (!body || sending) return;
    setSending(true);
    setProblem(null);
    const res = await exchangeTwoFactor(trustAllowed && trust ? { ...body, trust_browser: true } : body);
    switch (res.kind) {
      case "signed_in": {
        // A soft navigation does not reload the root layout's recorder, so settle here.
        settlePending();
        const due = backupCodesReminder(res.backupCodesLeft);
        if (due) {
          setSending(false);
          setReminder({ kind: due, left: res.backupCodesLeft ?? 0, next: res.next });
          return;
        }
        leaveFlow(res.next);
        return; // keep the loading state until the next page replaces this one
      }
      case "too_many_attempts":
        clearPending();
        router.replace(startOverPath("2fa_locked", asked));
        return;
      case "expired":
        clearPending();
        router.replace(startOverPath("2fa_expired", asked));
        return;
    }
    setSending(false);
    if (res.kind === "invalid_code" || res.kind === "code_used" || res.kind === "backup_code_used") {
      const n = left - 1;
      setWrong((w) => w + 1);
      setLeft(n);
      // A reused code is right, so it says nothing about the phone's clock.
      setStreak(res.kind === "invalid_code" && "code" in body ? streak + 1 : 0);
      setProblem({ kind: res.kind, left: n });
      // A backup code is selected for retyping; the authenticator boxes shake, then clear and refocus.
      if ("backup_code" in body) backupInput.current?.select();
      return;
    }
    setStreak(0);
    setProblem(res);
  };

  /** New digits in the boxes. Typing clears an error about the last code; the boxes clearing themselves after a wrong code does not. */
  const enterTotp = (next: string) => {
    setCode(next);
    if (next && problem) setProblem(null);
  };

  /** P1: the browser asks for a passkey; signing in with it lands like any other sign-in. */
  const usePasskey = async () => {
    setWays(false);
    setPasskey({ kind: "waiting" });
    const res = await signInWithPasskey({ mediation: "optional", verifyPath: TWO_FACTOR_PASSKEY_PATH });
    if (res.ok) {
      settlePending();
      leaveFlow(res.next);
      return; // keep waiting until the next page replaces this one
    }
    setPasskey({ kind: "failed", code: res.code });
  };

  const toggle = () => {
    const next: Mode = usingBackup ? "totp" : "backup";
    setMode(next);
    setWays(false);
    setProblem(null);
    // Focus after the input for the new mode has rendered.
    requestAnimationFrame(() => (next === "backup" ? backupInput.current : totpInput.current)?.focus());
  };

  const problemText = (() => {
    switch (problem?.kind) {
      case "invalid_code":
        return wrongTwoFactorMessage(usingBackup, problem.left);
      case "code_used":
        return usedTwoFactorMessage(problem.left);
      case "backup_code_used":
        return spentBackupCodeMessage(problem.left);
      case "network":
        return TWO_FACTOR_NETWORK_MESSAGE;
      case "error":
        return twoFactorErrorMessage(problem.code, usingBackup);
      default:
        return null;
    }
  })();
  const hint = twoFactorHint({ backup: usingBackup, left, streak });
  const shownHint = hint !== dismissed ? hint : null;
  const clearable = problem !== null;

  if (reminder) {
    // Signed in already: both ways out leave the flow.
    const none = reminder.kind === "none";
    return (
      <ObShell
        title={none ? "That was your last backup code" : backupCodesLeft(reminder.left)}
        lead={
          none
            ? "Make a new set now. Without one, losing your phone means waiting 24 hours to get back in."
            : "You just used one. Make a new set now so you can always get in if your phone is not with you."
        }
        actions={
          <>
            <BusyButton onClick={() => leaveFlow(SECURITY_SETTINGS_PATH)}>
              <ObIcon name="key" />
              Make new backup codes
            </BusyButton>
            <QuietAction onClick={() => leaveFlow(reminder.next)}>{none ? "Remind me next time" : "Not now"}</QuietAction>
          </>
        }
      >
        {none ? (
          <div className="tf-hint">
            <Notice tone="warn" dismissible>
              New codes replace any you saved before.
            </Notice>
          </div>
        ) : null}
      </ObShell>
    );
  }

  if (phase === "expired") {
    return (
      <ObShell
        title="This sign-in timed out"
        lead="For your safety, the second step has to happen within 5 minutes of the first. Sign in again to continue."
        actions={<BusyButton onClick={() => router.replace(signInAgainPath(asked))}>Sign in again</BusyButton>}
      />
    );
  }

  if (passkey) {
    const waiting = passkey.kind === "waiting";
    // P2 (cancelled, offline): try again. P3 (not this account's, failed): a code instead.
    const retry = passkey.kind === "failed" && passkeyRetryable(passkey.code);
    const useCode = () => {
      setPasskey(null);
      if (usingBackup) toggle();
      else requestAnimationFrame(() => totpInput.current?.focus());
    };
    return (
      <ObShell
        busy={waiting}
        title="Use your passkey"
        lead="Follow the prompt from your browser or device."
        actions={
          waiting || retry ? (
            <>
              <BusyButton busy={waiting} onClick={usePasskey}>
                <ObIcon name="finger" />
                Try again
              </BusyButton>
              <QuietAction disabled={waiting} onClick={useCode}>
                Enter a code instead
              </QuietAction>
            </>
          ) : (
            <>
              <BusyButton onClick={useCode}>Enter a code instead</BusyButton>
              <QuietAction
                onClick={() => {
                  setPasskey(null);
                  setWays(true);
                }}
              >
                Try another way
              </QuietAction>
            </>
          )
        }
      >
        {passkey.kind === "failed" ? (
          <Notice key={passkey.code} tone={retry ? "info" : "error"} dismissible code={passkey.code}>
            {twoFactorPasskeyMessage(passkey.code)}
          </Notice>
        ) : null}
      </ObShell>
    );
  }

  if (ways) {
    return (
      <ObShell
        title="Choose how to sign in"
        lead="Pick another way to confirm it’s you."
        actions={<QuietAction onClick={() => setWays(false)}>Back</QuietAction>}
      >
        <ObWays>
          {usingBackup ? (
            <ObWay icon="lock" label="Use your authenticator app" hint="The 6-digit code that changes every 30 seconds" onClick={toggle} />
          ) : (
            <ObWay icon="key" label="Use a backup code" hint="One of the codes you saved when you turned on two-factor" onClick={toggle} />
          )}
          {canPasskey ? (
            <ObWay icon="finger" label="Use a passkey" hint="Your fingerprint, face or security key" onClick={() => void usePasskey()} />
          ) : null}
          <ObWay icon="phone" label="I lost access to everything" hint="Turn two-factor off after a 24-hour wait" href={RECOVERY_PATH} />
          <ObWay icon="redo" label="Start over" hint="Sign in with a different account" href="/sign-in" />
        </ObWays>
      </ObShell>
    );
  }

  return (
    <ObShell
      busy={sending || phase === "checking"}
      title="2-step verification"
      lead={
        usingBackup ? (
          <>Enter one of the backup codes you saved when you turned on two-factor. Each code works once.</>
        ) : (
          <>Enter the 6-digit code from your authenticator app.</>
        )
      }
      actions={
        <>
          <BusyButton busy={sending} disabled={!ready} onClick={() => submit()}>
            Verify
          </BusyButton>
          <QuietAction onClick={() => setWays(true)} disabled={sending}>
            Try another way
          </QuietAction>
        </>
      }
    >
      {recovery ? (
        <Notice tone="info" dismissible code="recovery_pending">
          {recoveryPendingMessage(recovery)}
        </Notice>
      ) : null}
      {usingBackup ? (
        <form
          className="ob-f"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label className="ob-l" htmlFor="tf-backup">
            Backup code
          </label>
          <div className={`ob-in${refused ? " bad" : ""}`}>
            <input
              ref={backupInput}
              id="tf-backup"
              name="backup_code"
              value={backup}
              onChange={(e) => {
                setBackup(cleanBackupCode(e.target.value));
                if (clearable) setProblem(null);
              }}
              placeholder="xxxx-xxxx"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              maxLength={9}
              aria-invalid={refused || undefined}
              aria-describedby={problemText ? "tf-problem" : undefined}
            />
          </div>
        </form>
      ) : (
        <CodeBoxes
          inputRef={totpInput}
          value={code}
          onChange={enterTotp}
          onComplete={(value) => void submit({ code: value })}
          wrong={wrong}
          invalid={refused}
          busy={sending}
          describedBy={problemText ? "tf-problem" : undefined}
        />
      )}
      <div aria-live="polite">
        {problemText ? (
          <p id="tf-problem" className="ob-err" role="alert">
            {problemText}
            {problem?.kind === "network" ? (
              <>
                {" "}
                <button type="button" className="cp-link" onClick={() => submit()}>
                  Try again
                </button>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
      {shownHint ? (
        <div className="tf-hint">
          <Notice key={shownHint} tone={shownHint === "last_attempt" ? "warn" : "info"} onDismiss={() => setDismissed(shownHint)} code={shownHint}>
            {shownHint === "clock" ? (
              CLOCK_HINT_MESSAGE
            ) : (
              <>
                {lastAttemptMessage(usingBackup)}
                {usingBackup ? null : (
                  <>
                    {" "}
                    <button type="button" className="cp-link" onClick={toggle}>
                      Use a backup code instead.
                    </button>
                  </>
                )}
              </>
            )}
          </Notice>
        </div>
      ) : null}
      {trustAllowed ? (
        <div className="tf-trust">
          <label className="tf-trust-l">
            <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} aria-describedby="tf-trust-h" />
            Trust this browser for 30 days
          </label>
          <p id="tf-trust-h" className="sx-help">
            Don’t tick this on a shared or public computer.
          </p>
        </div>
      ) : null}
    </ObShell>
  );
}
