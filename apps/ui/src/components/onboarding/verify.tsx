"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_RETRY_AFTER,
  NETWORK_MESSAGE,
  errorMessage,
  resendCooldownMessage,
  resendIntent,
  resendLimitMessage,
  startEmail,
} from "@/lib/email-start";
import { MAX_CODE_ATTEMPTS, VERIFY_LEAD, countdown, verifyEmailCode, verifyNext } from "@/lib/email-verify";
import { confirmPasskeyAccount, passkeyError, passkeysSupported, signInWithPasskey } from "@/lib/auth/passkeys";
import { PASSKEY_NOTICES, accountMismatch, afterPasskey } from "@/lib/passkey-sign-in";
import { recordEmailSignIn, rememberSignIn } from "@/lib/last-signin";
import { readRememberedAccounts, rememberPasskeySignIn } from "@/lib/remembered-account";
import { offerHref, offerShownAt, shouldOfferPasskey } from "@/lib/passkey-offer";
import { sameAddress } from "@/lib/sso";
import { STALE_MESSAGE, codeStale, signedInElsewhere } from "@/lib/verify-tabs";
import { SHORT_SESSION_HINT, rememberCookie, rememberFromCookies } from "@/lib/remember-choice";
import { useRetryAfter } from "@/lib/retry-after";
import { entryHref } from "@/lib/entry-links";
import {
  type InviteJoin,
  type VerifyProblem,
  type VerifyWaysScreen,
  clearsOnTyping,
  inviteJoinBusy,
  inviteJoinNotice,
  verifyView,
  verifyWays,
  verifyWaysCopy,
} from "@/lib/verify-view";
import { leaveFlow } from "@/lib/leave-flow";
import { safeNext } from "@/lib/safe-next";
import { namePath } from "@/lib/onboarding-invite";
import { accountHasName } from "@/app/(auth)/verify/actions";
import { BusyButton, QuietAction } from "./auth-primitives";
import { Notice } from "../notice";
import { CodeBoxes } from "./code-boxes";
import { PasskeyMismatch } from "./passkey-mismatch";
import { ObIcon, ObShell, ObWay, ObWays } from "./ob";

/**
 * Six boxes over one real input, so typing, paste, autofill and one-time-code all work. The code
 * goes to `/api/auth/email/verify`; "Resend code" asks `/api/auth/email/start` again and restarts
 * the countdown from the server's `retry_after`.
 */
export function Verify({ invite }: { invite?: InviteJoin } = {}) {
  const router = useRouter();
  const params = useSearchParams();
  const email = params.get("email")?.trim() ?? "";
  // The entry links carry `flow` (signin or signup); a resend uses it, and signin without one.
  const flow = params.get("flow");
  const asked = params.get("next") ?? undefined;
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [resending, setResending] = useState(false);
  const [wrong, setWrong] = useState(0);
  const [problem, setProblem] = useState<VerifyProblem | null>(null);
  const [sent, setSent] = useState(false);
  // "Keep me signed in on this device for 30 days" (D2): unchecked, the session lasts 24 hours.
  const [remember, setRemember] = useState(true);
  // Identity's count of wrong guesses the current code still tolerates (null until it says).
  const [attempts, setAttempts] = useState<number | null>(null);
  // This tab asked for a newer code: a used code is then most likely the older one (V7).
  const [resent, setResent] = useState(false);
  // When the code on screen was sent: the page load, then each resend (V20 counts from it).
  const sentAt = useRef(Date.now());
  // "Didn't get the email?" (V10) or "Try another way" (94:1042) over the code step, or null.
  const [ways, setWays] = useState<VerifyWaysScreen | null>(null);
  // Signed in: the button says so while the next page loads.
  const [done, setDone] = useState(false);
  // The resend cooldown starts where `/api/auth/email/start` said (`retry_after`, #313).
  const [left, setLeft] = useRetryAfter(params.get("retry_after"));
  // A verify rate limit (429 `rate_limited`) blocks checking codes until it runs out.
  const [wait, setWait] = useRetryAfter(0);
  // A passkey is the way out when the email is slow (read after mount: SSR has none).
  const [passkeys, setPasskeys] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  // K9: the passkey sheet was closed; the code still works. A key shows the notice afresh.
  const [passkeyCancelled, setPasskeyCancelled] = useState(0);
  // K6: the passkey picked is another account's; nobody is signed in until the person chooses.
  const [mismatch, setMismatch] = useState<string | null>(null);
  useEffect(() => setPasskeys(passkeysSupported()), []);
  // The box as it was left in this browser (a reload, or back from another step).
  useEffect(() => setRemember(rememberFromCookies(document.cookie)), []);

  // No address to check a code against: start over.
  useEffect(() => {
    if (email) return;
    router.replace(asked ? `/sign-in?${new URLSearchParams({ next: asked })}` : "/sign-in");
  }, [email, asked, router]);

  useEffect(() => {
    if (problem?.kind === "rate_limited" && wait <= 0) setProblem(null);
  }, [problem, wait]);

  // Another tab finished signing this address in (V21): offer to continue rather than a code.
  const [elsewhere, setElsewhere] = useState(false);
  useEffect(() => {
    const seen = (e: StorageEvent) => {
      if (signedInElsewhere(e.key, e.newValue, email)) setElsewhere(true);
    };
    window.addEventListener("storage", seen);
    return () => window.removeEventListener("storage", seen);
  }, [email]);

  // A tab that comes back after the code's 15 minutes says so up front (V20).
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== "visible" || !codeStale(sentAt.current, Date.now())) return;
      setCode("");
      setProblem((p) => (p?.kind === "too_many_attempts" ? p : { kind: "stale" }));
    };
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);

  if (!email) return null;

  const view = verifyView(problem, wait);
  const locked = view.locked;
  // A wrong code stays in the boxes while they shake; it is not ready to send again.
  const ready = code.length === 6 && !sending && view.primary === "verify" && view.enabled;

  const verify = async (value = code) => {
    if (value.length !== 6 || sending || locked || wait > 0) return;
    setSending(true);
    setProblem(null);
    setSent(false);
    const res = await verifyEmailCode({
      email,
      code: value,
      remember,
      next: verifyNext(asked),
    });
    if (res.kind === "signed_in" || res.kind === "2fa_required") {
      // Read before this sign-in is remembered as an email one: does this device already sign
      // the account in with a passkey?
      const before = readRememberedAccounts().find((a) => sameAddress(a.email, email));
      recordEmailSignIn(res.kind, email);
      if (res.kind === "signed_in") {
        setDone(true);
        // An account without a name (a new address; Google and SSO bring one) is asked for it
        // once, on the name step, before anything else.
        const named = await accountHasName().catch(() => null);
        if (named === false) return leaveFlow(namePath(res.next));
        // K10: a code sign-in without a passkey here is offered one, once per device.
        if (named === true && shouldOfferPasskey({ supported: passkeys, remembered: before, shownAt: offerShownAt(email) })) {
          return leaveFlow(offerHref(res.next));
        }
      }
      leaveFlow(res.next);
      return; // keep the loading state until the next page replaces this one
    }
    setSending(false);
    switch (res.kind) {
      case "invalid_code":
        // The boxes shake, then clear and take focus (CodeBoxes `wrong`). The count of attempts
        // left is identity's, so reloading the page does not reset it.
        setWrong((n) => n + 1);
        setAttempts(res.attemptsLeft);
        setProblem({ kind: "invalid_code", left: res.attemptsLeft });
        break;
      case "code_used":
        // After a resend it is most likely the older code: it shakes and clears like a wrong one.
        // Otherwise its link was used elsewhere, and the digits stay for a look (V7, V14).
        if (resent) setWrong((n) => n + 1);
        setProblem({ kind: "code_used", resent, left: attempts });
        break;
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
    let res = await startEmail({ email, intent: resendIntent(flow), next: asked, resend: true });
    // A sign-up for an address that has an account since: the same code signs it in.
    if (res.kind === "error" && res.code === "account_exists") {
      res = await startEmail({ email, intent: "signin", next: asked, resend: true });
    }
    setResending(false);
    switch (res.kind) {
      case "sent":
        setLeft(res.retryAfter ?? DEFAULT_RETRY_AFTER);
        setWrong(0);
        setCode("");
        setProblem(null);
        setAttempts(MAX_CODE_ATTEMPTS);
        setResent(true);
        sentAt.current = Date.now();
        setSent(true);
        input.current?.focus();
        break;
      case "rate_limited":
        // V9: no code was sent; the resend row counts down with it.
        setLeft(res.retryAfter);
        setProblem({ kind: "resend", message: resendLimitMessage(res.retryAfter) });
        break;
      case "cooldown":
        // A code went out moments ago (another tab, or a reload that lost the countdown).
        setLeft(res.retryAfter);
        setProblem({ kind: "resend", message: resendCooldownMessage(res.retryAfter) });
        break;
      case "network":
        setProblem({ kind: "resend", message: NETWORK_MESSAGE });
        break;
      default:
        setProblem({ kind: "resend", message: errorMessage(res.code) });
    }
  };

  const passkeyDone = (res: { next: string; email?: string; onDevice?: boolean }) => {
    rememberPasskeySignIn(res.email ?? email, res.onDevice === true);
    rememberSignIn("passkey", res.email ?? email);
    leaveFlow(res.next);
  };

  /**
   * "Use a passkey instead" (K8), also Try another way's passkey row: the account's passkey (the
   * address narrows the browser's list). Cancelled (K9), the emailed code keeps working.
   */
  const passkey = async () => {
    if (passkeyBusy || sending) return;
    setWays(null);
    setPasskeyBusy(true);
    setProblem(null);
    setPasskeyCancelled(0);
    const res = await signInWithPasskey({ mediation: "optional", email, typed: email, next: asked, remember });
    if (res.ok) return passkeyDone(res); // keep the loading state until the next page replaces this one
    setPasskeyBusy(false);
    const other = accountMismatch(res, email);
    if (other) return setMismatch(other.account);
    const step = afterPasskey(res.code, "verify");
    if (step.notice) setPasskeyCancelled((n) => n + 1);
    if (step.message) setProblem({ kind: "passkey", message: step.message });
    input.current?.focus();
  };

  /** K6 "Continue as …": the passkey's account instead of the typed one. */
  const confirmOther = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    const res = await confirmPasskeyAccount();
    if (res.ok) return passkeyDone(res);
    setPasskeyBusy(false);
    setMismatch(null);
    const message = passkeyError(res.code);
    if (message) setProblem({ kind: "passkey", message });
  };

  const problemText = view.message;

  /** New digits in the boxes. Typing clears an error about the last code; the boxes clearing themselves after a wrong code does not. */
  const enter = (next: string) => {
    setCode(next);
    if (next && problem && clearsOnTyping(problem)) setProblem(null);
  };

  const keep = (checked: boolean) => {
    setRemember(checked);
    // The magic link opens in another tab: it reads the choice from this cookie.
    document.cookie = rememberCookie(checked, window.location.protocol === "https:");
  };

  // "Change" opens the page the code came from with the address in the field, keeping `next`.
  const changeHref = entryHref(resendIntent(flow) === "signin" ? "/sign-in" : "/sign-up", { email, next: asked });

  if (elsewhere && !done) {
    // The session cookie is shared, so the auth gate sends this tab on to `next` as well.
    return (
      <ObShell
        account={{ email }}
        title="You’re signed in"
        lead="You finished signing in in another tab."
        actions={
          <a className="ah-btn ah-btn--primary ah-btn--lg" href={safeNext(asked, "/")}>
            <ObIcon name="next" />
            Continue to APILens
          </a>
        }
      />
    );
  }

  // K6: the code for the typed address is already on its way, so "instead" just goes back to it.
  if (mismatch) {
    return (
      <PasskeyMismatch
        typed={email}
        account={mismatch}
        busy={passkeyBusy ? "confirm" : null}
        onConfirm={confirmOther}
        onCode={() => {
          setMismatch(null);
          setTimeout(() => input.current?.focus(), 0);
        }}
        onBack={() => setMismatch(null)}
      />
    );
  }

  if (ways) {
    const copy = verifyWaysCopy(ways, email);
    const pick = (key: "new_code" | "passkey" | "email") => {
      if (key === "passkey") return void passkey();
      setWays(null);
      void resend();
    };
    return (
      <ObShell
        busy={resending || passkeyBusy}
        account={ways === "help" ? { email, changeHref } : undefined}
        title={copy.title}
        lead={copy.lead}
        actions={<QuietAction onClick={() => setWays(null)}>Back</QuietAction>}
      >
        <ObWays>
          {verifyWays(ways, { email, resendIn: left, passkeys }).map((w) =>
            w.key === "email" ? (
              <ObWay key={w.key} icon="user" label={w.label} hint={w.hint} href={changeHref} />
            ) : (
              <ObWay
                key={w.key}
                icon={w.key === "passkey" ? "finger" : ways === "help" ? "redo" : "mail"}
                label={w.label}
                hint={w.hint}
                disabled={w.disabled}
                onClick={() => pick(w.key)}
              />
            ),
          )}
        </ObWays>
      </ObShell>
    );
  }

  return (
    <ObShell
      busy={sending || resending || passkeyBusy}
      account={{ email, changeHref }}
      title="Check your email"
      lead={VERIFY_LEAD}
      actions={
        <>
          {view.primary === "new_code" ? (
            <BusyButton busy={resending} disabled={left > 0} onClick={resend}>
              <ObIcon name="redo" />
              {left > 0 ? `Send a new code in ${countdown(left)}` : "Send a new code"}
            </BusyButton>
          ) : view.primary === "retry" ? (
            <BusyButton busy={sending} disabled={code.length !== 6} onClick={() => verify()}>
              <ObIcon name="redo" />
              Try again
            </BusyButton>
          ) : (
            <BusyButton busy={sending && !done} disabled={!ready && !done} onClick={() => verify()}>
              {done ? (
                <>
                  <ObIcon name="done" />
                  Signed in
                </>
              ) : sending && invite ? (
                inviteJoinBusy(invite)
              ) : (
                "Verify"
              )}
            </BusyButton>
          )}
          {passkeys ? (
            // K8: one visible way to the account's passkey on another device or this one.
            <button
              type="button"
              className={`ah-btn ah-btn--secondary au-btn-full sx-provider${passkeyBusy ? " is-busy" : ""}`}
              onClick={passkey}
              disabled={passkeyBusy || sending || done}
              aria-busy={passkeyBusy || undefined}
            >
              {passkeyBusy ? <span className="sx-spin" aria-hidden="true" /> : <ObIcon name="key" />}
              Use a passkey instead
            </button>
          ) : null}
          {view.resendRow ? (
            resent ? (
              // After one resend, the next step is help rather than a third email (V8).
              <QuietAction lead="Still nothing?" onClick={() => setWays("help")}>
                Get help
              </QuietAction>
            ) : (
              <QuietAction lead="Didn’t get a code?" onClick={left > 0 ? undefined : resend} busy={resending}>
                {left > 0 ? `Resend in ${countdown(left)}` : resending ? "Sending…" : "Resend code"}
              </QuietAction>
            )
          ) : null}
          <QuietAction onClick={() => setWays("other")}>Try another way</QuietAction>
        </>
      }
    >
      {invite ? <Notice dismissible>{inviteJoinNotice(invite)}</Notice> : null}
      {passkeyCancelled > 0 ? (
        <Notice key={`pk-${passkeyCancelled}`} code="verify_cancelled" onDismiss={() => setPasskeyCancelled(0)}>
          {PASSKEY_NOTICES.verify_cancelled}
        </Notice>
      ) : null}
      {problem?.kind === "stale" ? (
        <Notice tone="warn" code="stale" dismissible>
          {STALE_MESSAGE}
        </Notice>
      ) : null}
      <CodeBoxes
        inputRef={input}
        value={code}
        onChange={enter}
        onComplete={(value) => void verify(value)}
        wrong={wrong}
        invalid={view.invalid}
        locked={locked}
        busy={sending}
        describedBy={problemText ? "verify-problem" : undefined}
      />
      <div aria-live="polite">
        {problemText ? (
          <p id="verify-problem" className="ob-err" role="alert">
            {problemText}
          </p>
        ) : sent ? (
          <p className="ob-note">
            <ObIcon name="done" />
            <span>New code sent. Check your inbox.</span>
          </p>
        ) : null}
      </div>
      <label className="ob-keep">
        <input type="checkbox" checked={remember} onChange={(e) => keep(e.target.checked)} aria-describedby={remember ? undefined : "verify-keep"} />
        <span>
          Keep me signed in on this device for 30 days
          {remember ? null : <small id="verify-keep">{SHORT_SESSION_HINT}</small>}
        </span>
      </label>
    </ObShell>
  );
}
