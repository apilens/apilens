"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { DEFAULT_RETRY_AFTER, NETWORK_MESSAGE, errorMessage, startEmail } from "@/lib/email-start";
import {
  EXPIRED_MESSAGE,
  LOCKED_MESSAGE,
  MAX_CODE_ATTEMPTS,
  VERIFY_NETWORK_MESSAGE,
  countdown,
  verifyEmailCode,
  verifyNext,
  verifyErrorMessage,
  verifyRateLimitMessage,
  wrongCodeMessage,
} from "@/lib/email-verify";
import { passkeyError, passkeysSupported, signInWithPasskey } from "@/lib/auth/passkeys";
import { recordEmailSignIn, rememberSignIn } from "@/lib/last-signin";
import { rememberAccount } from "@/lib/remembered-account";
import { leaveFlow } from "@/lib/leave-flow";
import { namePath } from "@/lib/onboarding-invite";
import { clearPendingName, fullName, peekPendingName } from "@/lib/pending-name";
import { saveNameIfMissing } from "@/app/(auth)/verify/actions";
import { useCodeKeys } from "./code-keys";
import { ObIcon, ObShell } from "./ob";

type Problem =
  | { kind: "invalid_code"; left: number }
  | { kind: "code_expired" }
  | { kind: "too_many_attempts" }
  | { kind: "rate_limited" }
  | { kind: "network" }
  | { kind: "error"; code: string }
  | { kind: "resend"; message: string }
  | { kind: "passkey"; message: string };

/** Whole seconds from a query value, or 0. */
function secondsParam(raw: string | null): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 3600) : 0;
}

/** Counts `seconds` down to zero, one tick a second. */
function useCountdown(initial: number) {
  const [left, setLeft] = useState(initial);
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  return [left, setLeft] as const;
}

/**
 * Six boxes over one real input, so typing, paste, autofill and one-time-code all work. The code
 * goes to `/api/auth/email/verify`; "Resend code" asks `/api/auth/email/start` again and restarts
 * the countdown from the server's `retry_after`.
 */
export function Verify() {
  const router = useRouter();
  const params = useSearchParams();
  const email = params.get("email")?.trim() ?? "";
  // The unified entry asks with `signup`; a magic-link problem page re-sends with `signin`.
  const intent = params.get("flow") === "signin" ? "signin" : "signup";
  const asked = params.get("next") ?? undefined;
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [resending, setResending] = useState(false);
  const [wrong, setWrong] = useState(0);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [sent, setSent] = useState(false);
  const [shake, setShake] = useState(false);
  // Signed in: the button says so while the next page loads.
  const [done, setDone] = useState(false);
  // The resend cooldown starts where `/api/auth/email/start` said (`retry_after`, #313).
  const [left, setLeft] = useCountdown(secondsParam(params.get("retry_after")));
  // A verify rate limit (429 `rate_limited`) blocks checking codes until it runs out.
  const [wait, setWait] = useCountdown(0);
  // A passkey is the way out when the email is slow (read after mount: SSR has none).
  const [passkeys, setPasskeys] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  useEffect(() => setPasskeys(passkeysSupported()), []);

  // No address to check a code against: start over.
  useEffect(() => {
    if (email) return;
    router.replace(asked ? `/sign-in?${new URLSearchParams({ next: asked })}` : "/sign-in");
  }, [email, asked, router]);

  useEffect(() => {
    if (problem?.kind === "rate_limited" && wait <= 0) setProblem(null);
  }, [problem, wait]);

  // Digits typed or a code pasted anywhere on the page go into the code (see `enter` below).
  const enterRef = useRef<(text: string) => void>(() => {});
  useCodeKeys(input, code, (text) => enterRef.current(text));

  if (!email) return null;

  const locked = problem?.kind === "too_many_attempts";
  const ready = code.length === 6 && !sending && !locked && wait <= 0;

  const verify = async (value = code) => {
    if (value.length !== 6 || sending || locked || wait > 0) return;
    setSending(true);
    setProblem(null);
    setSent(false);
    const res = await verifyEmailCode({
      email,
      code: value,
      remember: true,
      next: verifyNext(asked),
    });
    if (res.kind === "signed_in" || res.kind === "2fa_required") {
      recordEmailSignIn(res.kind, email);
      if (res.kind === "signed_in") {
        setDone(true);
        // A new account: save the name typed on the create-account form (only if unset). One that
        // came in through sign-in has none to save, so it is asked for first, on the name step.
        // The name stays in storage until the save confirms: a failed one must still reach the
        // name step's prefill, or the user is asked to type it a second time.
        const kept = peekPendingName(email);
        const saved = await saveNameIfMissing(kept ? fullName(kept.first, kept.last) : null).catch(() => null);
        if (saved === false) return leaveFlow(namePath(res.next));
        if (saved) clearPendingName();
      }
      leaveFlow(res.next);
      return; // keep the loading state until the next page replaces this one
    }
    setSending(false);
    switch (res.kind) {
      case "invalid_code": {
        const n = wrong + 1;
        setWrong(n);
        setCode("");
        setShake(true);
        setProblem({ kind: "invalid_code", left: MAX_CODE_ATTEMPTS - n });
        input.current?.focus();
        break;
      }
      case "rate_limited":
        setWait(res.retryAfter);
        setProblem({ kind: "rate_limited" });
        break;
      case "too_many_attempts":
        setCode("");
        setProblem(res);
        break;
      default:
        setProblem(res);
    }
  };

  const resend = async () => {
    if (resending || left > 0) return;
    setResending(true);
    setSent(false);
    const res = await startEmail({ email, intent, next: asked });
    setResending(false);
    switch (res.kind) {
      case "sent":
        setLeft(res.retryAfter ?? DEFAULT_RETRY_AFTER);
        setWrong(0);
        setCode("");
        setProblem(null);
        setSent(true);
        input.current?.focus();
        break;
      case "rate_limited":
        setLeft(res.retryAfter);
        setProblem({ kind: "resend", message: `Too many codes requested. You can ask for a new one in ${countdown(res.retryAfter)}.` });
        break;
      case "network":
        setProblem({ kind: "resend", message: NETWORK_MESSAGE });
        break;
      default:
        setProblem({ kind: "resend", message: errorMessage(res.code) });
    }
  };

  const passkey = async () => {
    if (passkeyBusy || sending) return;
    setPasskeyBusy(true);
    setProblem(null);
    const res = await signInWithPasskey({ mediation: "optional", email, next: asked });
    if (res.ok) {
      rememberAccount(res.email ?? email, "passkey");
      rememberSignIn("passkey", res.email ?? email);
      leaveFlow(res.next);
      return; // keep the loading state until the next page replaces this one
    }
    setPasskeyBusy(false);
    const message = passkeyError(res.code);
    if (message) setProblem({ kind: "passkey", message });
    input.current?.focus();
  };

  const problemText = (() => {
    switch (problem?.kind) {
      case "invalid_code":
        return wrongCodeMessage(problem.left);
      case "code_expired":
        return EXPIRED_MESSAGE;
      case "too_many_attempts":
        return LOCKED_MESSAGE;
      case "rate_limited":
        return verifyRateLimitMessage(wait);
      case "network":
        return VERIFY_NETWORK_MESSAGE;
      case "error":
        return verifyErrorMessage(problem.code);
      case "resend":
      case "passkey":
        return problem.message;
      default:
        return null;
    }
  })();
  const offerResend = problem?.kind === "code_expired" || problem?.kind === "too_many_attempts";

  /** The code field's new value, from the input, a key typed elsewhere, or a paste. */
  const enter = (text: string) => {
    if (locked || sending) return;
    const next = text.replace(/\D/g, "").slice(0, 6);
    setCode(next);
    if (problem?.kind === "invalid_code" || problem?.kind === "network" || problem?.kind === "error") setProblem(null);
    // A pasted or autofilled code submits itself.
    if (next.length === 6 && code.length < 6) void verify(next);
  };
  enterRef.current = enter;

  const cell = (i: number) => (
    <span key={i} className={i === code.length && !locked ? "cur" : undefined} aria-hidden="true">
      {code[i] ?? ""}
    </span>
  );

  const changeHref = asked ? `/sign-in?${new URLSearchParams({ next: asked })}` : "/sign-in";

  return (
    <ObShell
      busy={sending || resending || passkeyBusy}
      account={{ email, changeHref }}
      title="Almost there"
      lead="Type the 6-digit code we just emailed you."
      actions={
        <>
          <button
            type="button"
            className={`ah-btn ah-btn--primary ah-btn--lg${!ready && !done ? " is-disabled" : ""}${sending && !done ? " is-loading" : ""}`}
            onClick={() => verify()}
            disabled={!ready}
            aria-busy={sending || undefined}
          >
            {done ? (
              <>
                <ObIcon name="done" />
                Signed in
              </>
            ) : (
              "Verify"
            )}
          </button>
          {/* The one other way in: a new code and another address are already on screen. */}
          {passkeys ? (
            <button type="button" className="ah-btn ah-btn--ghost" onClick={passkey} disabled={sending || passkeyBusy} aria-busy={passkeyBusy || undefined}>
              {passkeyBusy ? "Waiting for your passkey…" : "Use a passkey instead"}
            </button>
          ) : null}
        </>
      }
    >
      <div
        className={`ob-code6${shake ? " is-shake" : ""}${locked ? " is-locked" : ""}`}
        onClick={() => input.current?.focus()}
        onAnimationEnd={() => setShake(false)}
      >
        {[0, 1, 2, 3, 4, 5].map(cell)}
        <input
          ref={input}
          value={code}
          onChange={(e) => enter(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && verify()}
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          maxLength={6}
          disabled={locked}
          aria-label="6-digit code"
          aria-invalid={problem?.kind === "invalid_code" || undefined}
          aria-describedby={problemText ? "verify-problem" : undefined}
        />
      </div>
      <div aria-live="polite">
        {problemText ? (
          <p id="verify-problem" className="ob-err" role="alert">
            {problemText}
            {offerResend && left <= 0 ? (
              <>
                {" "}
                <button type="button" className="cp-link" onClick={resend} disabled={resending}>
                  Send a new code
                </button>
              </>
            ) : null}
            {problem?.kind === "network" ? (
              <>
                {" "}
                <button type="button" className="cp-link" onClick={() => verify()}>
                  Try again
                </button>
              </>
            ) : null}
          </p>
        ) : sent ? (
          <p className="ob-note">
            <ObIcon name="done" />
            <span>New code sent. Check your inbox.</span>
          </p>
        ) : null}
      </div>
      <p className="sx-resend" aria-live="off">
        Didn’t get a code?{" "}
        {left > 0 ? (
          <span className="t">Resend in {countdown(left)}</span>
        ) : (
          <button type="button" className="cp-link" onClick={resend} disabled={resending} aria-busy={resending || undefined}>
            {resending ? "Sending…" : "Resend code"}
          </button>
        )}
      </p>
    </ObShell>
  );
}
