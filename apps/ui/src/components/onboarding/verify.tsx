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
import { useRetryAfter } from "@/lib/retry-after";
import { entryHref } from "@/lib/entry-links";
import { leaveFlow } from "@/lib/leave-flow";
import { namePath } from "@/lib/onboarding-invite";
import { accountHasName } from "@/app/(auth)/verify/actions";
import { BusyButton, QuietAction } from "./auth-primitives";
import { CodeBoxes } from "./code-boxes";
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
  // Signed in: the button says so while the next page loads.
  const [done, setDone] = useState(false);
  // The resend cooldown starts where `/api/auth/email/start` said (`retry_after`, #313).
  const [left, setLeft] = useRetryAfter(params.get("retry_after"));
  // A verify rate limit (429 `rate_limited`) blocks checking codes until it runs out.
  const [wait, setWait] = useRetryAfter(0);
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

  if (!email) return null;

  const locked = problem?.kind === "too_many_attempts";
  // A wrong code stays in the boxes while they shake; it is not ready to send again.
  const ready = code.length === 6 && !sending && !locked && wait <= 0 && problem?.kind !== "invalid_code";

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
        // An account without a name (a new address; Google and SSO bring one) is asked for it
        // once, on the name step, before anything else.
        const named = await accountHasName().catch(() => null);
        if (named === false) return leaveFlow(namePath(res.next));
      }
      leaveFlow(res.next);
      return; // keep the loading state until the next page replaces this one
    }
    setSending(false);
    switch (res.kind) {
      case "invalid_code": {
        const n = wrong + 1;
        // The boxes shake, then clear and take focus (CodeBoxes `wrong`).
        setWrong(n);
        setProblem({ kind: "invalid_code", left: MAX_CODE_ATTEMPTS - n });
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

  /** New digits in the boxes. Typing clears an error about the last code; the boxes clearing themselves after a wrong code does not. */
  const enter = (next: string) => {
    setCode(next);
    if (next && (problem?.kind === "invalid_code" || problem?.kind === "network" || problem?.kind === "error")) setProblem(null);
  };

  // "Change" opens the page the code came from with the address in the field, keeping `next`.
  const changeHref = entryHref(intent === "signin" ? "/sign-in" : "/sign-up", { email, next: asked });

  return (
    <ObShell
      busy={sending || resending || passkeyBusy}
      account={{ email, changeHref }}
      title="Almost there"
      lead="Type the 6-digit code we just emailed you."
      actions={
        <>
          <BusyButton busy={sending && !done} disabled={!ready && !done} onClick={() => verify()}>
            {done ? (
              <>
                <ObIcon name="done" />
                Signed in
              </>
            ) : (
              "Verify"
            )}
          </BusyButton>
          {/* The one other way in: a new code and another address are already on screen. */}
          {passkeys ? (
            <QuietAction onClick={passkey} disabled={sending} busy={passkeyBusy}>
              {passkeyBusy ? "Waiting for your passkey…" : "Use a passkey instead"}
            </QuietAction>
          ) : null}
        </>
      }
    >
      <CodeBoxes
        inputRef={input}
        value={code}
        onChange={enter}
        onComplete={(value) => void verify(value)}
        wrong={wrong}
        invalid={problem?.kind === "invalid_code"}
        locked={locked}
        busy={sending}
        describedBy={problemText ? "verify-problem" : undefined}
      />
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
      <QuietAction lead="Didn’t get a code?" onClick={left > 0 ? undefined : resend} busy={resending}>
        {left > 0 ? `Resend in ${countdown(left)}` : resending ? "Sending…" : "Resend code"}
      </QuietAction>
    </ObShell>
  );
}
