"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { clearPending, settlePending } from "@/lib/last-signin";
import { RECOVERY_PATH } from "@/lib/recovery-client";
import { leaveFlow } from "@/lib/leave-flow";
import {
  MAX_TWO_FACTOR_ATTEMPTS,
  TWO_FACTOR_NETWORK_MESSAGE,
  type TwoFactorProof,
  cleanBackupCode,
  cleanTotp,
  exchangeTwoFactor,
  isBackupCode,
  startOverPath,
  twoFactorErrorMessage,
  wrongTwoFactorMessage,
} from "@/lib/two-factor";
import { useCodeKeys } from "./code-keys";
import { ObShell, ObWay, ObWays } from "./ob";

type Mode = "totp" | "backup";

type Problem = { kind: "invalid_code"; left: number } | { kind: "network" } | { kind: "error"; code: string };

/**
 * The two-factor step (#320): a sign-in (email code, magic link, Google/GitHub, SSO) answered
 * `2fa_required` and parked its pre-auth token in an httpOnly cookie. This page asks for the
 * 6-digit code from the authenticator app (or, toggled, a `xxxx-xxxx` backup code) and posts it to
 * `/api/auth/2fa/exchange`, which reads the token from that cookie. Identity allows five wrong
 * answers per pending sign-in; the fifth, or a pending sign-in that has expired, goes back to
 * sign-in with a notice. "Lost your device?" starts account recovery.
 */
export function TwoFactor({ next: asked }: { next?: string | null }) {
  const router = useRouter();
  const totpInput = useRef<HTMLInputElement>(null);
  const backupInput = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<Mode>("totp");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState("");
  const [sending, setSending] = useState(false);
  const [wrong, setWrong] = useState(0);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [shake, setShake] = useState(false);
  const [ways, setWays] = useState(false);

  const usingBackup = mode === "backup";
  const ready = !sending && (usingBackup ? isBackupCode(backup) : code.length === 6);

  const submit = async (proof?: TwoFactorProof) => {
    const body: TwoFactorProof | null =
      proof ?? (usingBackup ? (isBackupCode(backup) ? { backup_code: backup } : null) : code.length === 6 ? { code } : null);
    if (!body || sending) return;
    setSending(true);
    setProblem(null);
    const res = await exchangeTwoFactor(body);
    switch (res.kind) {
      case "signed_in":
        // A soft navigation does not reload the root layout's recorder, so settle here.
        settlePending();
        leaveFlow(res.next);
        return; // keep the loading state until the next page replaces this one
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
    if (res.kind === "invalid_code") {
      const n = wrong + 1;
      setWrong(n);
      setProblem({ kind: "invalid_code", left: MAX_TWO_FACTOR_ATTEMPTS - n });
      if ("backup_code" in body) {
        backupInput.current?.select();
      } else {
        setCode("");
        setShake(true);
        totpInput.current?.focus();
      }
      return;
    }
    setProblem(res);
  };

  /** The authenticator code's new value, from the input, a key typed elsewhere, or a paste. */
  const enterTotp = (text: string) => {
    if (sending) return;
    const next = cleanTotp(text);
    setCode(next);
    if (problem?.kind === "invalid_code" || problem?.kind === "network" || problem?.kind === "error") setProblem(null);
    // A pasted or autofilled code submits itself.
    if (next.length === 6 && code.length < 6) void submit({ code: next });
  };
  // Digits typed or a code pasted anywhere on the page go into the authenticator code.
  useCodeKeys(totpInput, code, enterTotp, !ways && !usingBackup);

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
      case "network":
        return TWO_FACTOR_NETWORK_MESSAGE;
      case "error":
        return twoFactorErrorMessage(problem.code, usingBackup);
      default:
        return null;
    }
  })();
  const clearable = problem?.kind === "invalid_code" || problem?.kind === "network" || problem?.kind === "error";

  const cell = (i: number) => (
    <span key={i} className={i === code.length ? "cur" : undefined} aria-hidden="true">
      {code[i] ?? ""}
    </span>
  );

  if (ways) {
    return (
      <ObShell
        title="Choose how to sign in"
        lead="Pick another way to confirm it’s you."
        actions={
          <button type="button" className="ah-btn ah-btn--ghost" onClick={() => setWays(false)}>
            Back
          </button>
        }
      >
        <ObWays>
          {usingBackup ? (
            <ObWay icon="lock" label="Use your authenticator app" hint="The 6-digit code that changes every 30 seconds" onClick={toggle} />
          ) : (
            <ObWay icon="lock" label="Use a backup code" hint="One of the codes you saved when you turned on two-factor" onClick={toggle} />
          )}
          <ObWay icon="help" label="I lost my device" hint="Turn two-factor off after a 24-hour wait" href={RECOVERY_PATH} />
          <ObWay icon="back" label="Start over" hint="Sign in with a different account" href="/sign-in" />
        </ObWays>
      </ObShell>
    );
  }

  return (
    <ObShell
      busy={sending}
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
          <button
            type="button"
            className={`ah-btn ah-btn--primary ah-btn--lg${!ready ? " is-disabled" : ""}${sending ? " is-loading" : ""}`}
            onClick={() => submit()}
            disabled={!ready}
            aria-busy={sending || undefined}
          >
            Verify
          </button>
          <button type="button" className="ah-btn ah-btn--ghost" onClick={() => setWays(true)} disabled={sending}>
            Try another way
          </button>
        </>
      }
    >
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
          <div className={`ob-in${problem?.kind === "invalid_code" ? " bad" : ""}`}>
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
              aria-invalid={problem?.kind === "invalid_code" || undefined}
              aria-describedby={problemText ? "tf-problem" : undefined}
            />
          </div>
        </form>
      ) : (
        <div className={`ob-code6${shake ? " is-shake" : ""}`} onClick={() => totpInput.current?.focus()} onAnimationEnd={() => setShake(false)}>
          {[0, 1, 2, 3, 4, 5].map(cell)}
          <input
            ref={totpInput}
            value={code}
            onChange={(e) => enterTotp(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={6}
            aria-label="6-digit code"
            aria-invalid={problem?.kind === "invalid_code" || undefined}
            aria-describedby={problemText ? "tf-problem" : undefined}
          />
        </div>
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
    </ObShell>
  );
}
