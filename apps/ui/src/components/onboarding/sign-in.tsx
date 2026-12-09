"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  type PasskeyResult,
  conditionalMediationAvailable,
  passkeyError,
  passkeysSupported,
  signInWithPasskey,
} from "@/lib/auth/passkeys";
import { LINKS, extLink } from "@/lib/links";
import { NETWORK_MESSAGE, errorMessage, rateLimitMessage, startEmail } from "@/lib/email-start";
import { suggestEmail } from "@/lib/email-typo";
import { googleStartHref } from "@/lib/google-sign-in";
import {
  type RememberedAccount,
  emailInitials,
  fitsMaskedEmail,
  forgetAccount,
  readRememberedAccount,
  relativeDay,
  rememberAccount,
} from "@/lib/remembered-account";
import { SIGN_IN_NOTICES, type SignInNotice } from "@/lib/sign-in-notice";
import { clearPending, forgetSignIn, markPending, rememberSignIn } from "@/lib/last-signin";
import { ssoRequiredMatch } from "@/lib/sso";
import type { InvitedHint } from "@/lib/invited-hint";
import { leaveFlow } from "@/lib/leave-flow";
import { signInLayout } from "@/lib/sign-in-layout";
import { checkNames } from "@/lib/sign-up-names";
import { BusyButton, QuietAction } from "./auth-primitives";
import { ObIcon, ObShell, describedBy } from "./ob";
import { SignInNoticeBanner } from "./sign-in-notice";
import { useSSOLookup } from "./sso";

const valid = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The address typed before Continue, so Back from `/verify` returns to it (this tab only). */
const DRAFT_KEY = "apilens.sign-in-email";
function readDraft(): string {
  try {
    return window.sessionStorage.getItem(DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}
function writeDraft(email: string) {
  try {
    window.sessionStorage.setItem(DRAFT_KEY, email);
  } catch {
    // Blocked storage: Back just shows an empty field.
  }
}

/**
 * Identifier first (Figma 78:557): one work email and Continue, and APILens picks the way in,
 * with no list of methods to choose from. Google sits below "or" when it is configured. `/sign-in`
 * asks for the code with the `signin` intent (an address with no account is emailed an offer to
 * sign up instead, so the answer never says which addresses have accounts); `/sign-up` uses
 * `signup`.
 *
 *   1. A domain with SSO goes to that SSO. Enforced, it is the only way; optional, "Email me a
 *      code instead" stays as the quiet action.
 *   2. An account this device last signed in to with a passkey gets the passkey prompt. Cancelled
 *      or refused, it goes straight on to the email code.
 *   3. Everyone else gets a 6-digit code by email.
 *
 * Any passkey (a phone, a security key) is offered in the email field's autofill (conditional
 * mediation), never as a separate button. A remembered account shows as Google's account chooser
 * instead of the field. `next` is where to land; `notice` (from `?error=`/`?reason=`) sits above.
 */
export function SignIn({
  mode = "signin",
  next,
  notice,
  invited,
  googleStart,
}: {
  mode?: "signin" | "signup";
  next?: string;
  notice?: SignInNotice | null;
  /** Who the invitation in `next` is for, resolved on the server (lib/invited-hint.ts). */
  invited?: InvitedHint;
  /** Identity's Google start URL when Google sign-in is configured (lib/google-start.ts). */
  googleStart?: string;
}) {
  const router = useRouter();
  // Read after mount: the server render (and a blocked store) shows the email field.
  const [remembered, setRemembered] = useState<RememberedAccount | null>(null);
  // False until the device has been read: the autofill request waits, so a remembered account
  // never starts (and at once cancels) one.
  const [deviceRead, setDeviceRead] = useState(false);
  const [email, setEmail] = useState("");
  useEffect(() => {
    // Landing here means any earlier sign-in ended (finished, failed or abandoned).
    clearPending();
    // Creating an account always shows the form, never the remembered-account chooser.
    let account = mode === "signup" ? null : readRememberedAccount();
    // From an invitation, never offer an account the invitation isn't for.
    if (account && invited && !fitsMaskedEmail(account.email, invited.emailMasked)) account = null;
    setRemembered(account);
    if (!account) setEmail((typed) => typed || readDraft());
    setDeviceRead(true);
  }, []);
  const [touched, setTouched] = useState(false);
  // Sign up's names (87:1008); checked when Create account is pressed.
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [namesChecked, setNamesChecked] = useState(false);
  const firstInput = useRef<HTMLInputElement | null>(null);
  // Read by the autofill request, which starts before the box can change.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limitedUntil, setLimitedUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [dismissedTypo, setDismissedTypo] = useState<string | null>(null);
  const bad = touched && !remembered && !valid(email);
  const signup = mode === "signup";
  const names = checkNames({ first: firstName, last: lastName });
  const firstErr = signup && namesChecked ? names.first : null;
  const lastErr = signup && namesChecked ? names.last : null;
  // The address every method acts on: the remembered account, else the typed one once it is valid.
  const address = remembered ? remembered.email : valid(email) ? email.trim() : null;
  const sso = useSSOLookup(address, next);
  const enforced = sso.match?.enforced === true;
  const [ssoNotice, setSsoNotice] = useState(false);
  // Passkeys: assumed until the browser proves it has no WebAuthn (most do, so no layout shift).
  const [passkeys, setPasskeys] = useState(true);
  // The browser offers passkeys in the field's autofill: the field then carries the Passkey badge.
  const [autofillReady, setAutofillReady] = useState(false);
  // Set once a passkey attempt the user made did not sign them in: Continue then sends a code.
  const [passkeyFailed, setPasskeyFailed] = useState(false);
  const emailInput = useRef<HTMLInputElement | null>(null);
  const continueButton = useRef<HTMLButtonElement | null>(null);
  // Focus moves after the re-render that shows (and re-enables) its target.
  const focusEmail = useRef(false);
  const focusContinue = useRef(false);
  // The pending conditional (autofill) request; aborted before any other method starts.
  const autofill = useRef<AbortController | null>(null);
  const [autofillRound, setAutofillRound] = useState(0);
  const stopAutofill = () => {
    autofill.current?.abort();
    autofill.current = null;
  };

  // Continue's passkey step: only for the account this device last signed in to with one.
  const passkeyFirst = passkeys && !passkeyFailed && remembered?.method === "passkey";
  const typo = !remembered && valid(email) ? suggestEmail(email) : null;
  const showTypo = typo !== null && typo !== dismissedTypo && !same(typo, email);

  const waitLeft = limitedUntil ? Math.ceil((limitedUntil - now) / 1000) : 0;
  const limited = limitedUntil !== null && waitLeft > 0;
  useEffect(() => {
    if (limitedUntil === null) return;
    if (waitLeft <= 0) {
      setLimitedUntil(null);
      setError(null);
      return;
    }
    const t = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(t);
  }, [limitedUntil, waitLeft]);

  const signedIn = (res: Extract<PasskeyResult, { ok: true }>, fallbackEmail?: string) => {
    const who = res.email ?? fallbackEmail;
    if (who) {
      rememberAccount(who, "passkey");
      rememberSignIn("passkey", who);
    }
    leaveFlow(res.next);
  };

  // Offer passkeys in the email field's autofill while the field is on screen.
  useEffect(() => {
    if (!passkeysSupported()) {
      setPasskeys(false);
      return;
    }
    // Sign up offers no passkey: a passkey belongs to an account that already exists.
    if (!deviceRead || remembered || mode === "signup") return;
    const ctl = new AbortController();
    autofill.current = ctl;
    void (async () => {
      if (!(await conditionalMediationAvailable()) || ctl.signal.aborted) return;
      setAutofillReady(true);
      const res = await signInWithPasskey({ mediation: "conditional", signal: ctl.signal, next });
      if (ctl.signal.aborted) return;
      if (res.ok) return signedIn(res);
      // Only a passkey the user picked from the autofill (unknown, or it failed) says anything and
      // is offered again. Any other failure (most likely the options call: offline, rate limited)
      // is no news to someone who has not done anything yet, Continue works without it, and
      // re-arming at once would just repeat it; the next failed Continue offers autofill again.
      if (res.code === "passkey_unknown" || res.code === "passkey_failed") {
        setError(passkeyError(res.code));
        setPasskeyFailed(true);
        setAutofillRound((n) => n + 1);
      }
    })();
    return () => ctl.abort();
    // signedIn only closes over the router, so it is not a dependency.
  }, [deviceRead, remembered, next, autofillRound]);

  // "Not you?" puts the cursor back in the (now empty) field; a passkey that did not sign in
  // puts it on Continue, which now sends the code.
  useEffect(() => {
    if (!remembered && focusEmail.current) {
      focusEmail.current = false;
      emailInput.current?.focus();
    }
  }, [remembered]);
  useEffect(() => {
    if (!busy && focusContinue.current) {
      focusContinue.current = false;
      continueButton.current?.focus();
    }
  }, [busy]);

  /** Sends the 6-digit code and goes to `/verify`; shows why when it cannot. */
  const sendCode = async (address: string) => {
    const res = await startEmail(
      signup
        ? { email: address, intent: "signup", next, firstName: firstName.trim(), lastName: lastName.trim() }
        : { email: address, intent: "signin", next },
    );
    if (res.kind === "sent") {
      router.push(res.next);
      return; // keep the loading state until /verify replaces this page
    }
    setBusy(false);
    if (res.kind === "error" && res.code === "sso_required") {
      const required = ssoRequiredMatch(res.startUrl);
      if (required) {
        sso.remember(address, required);
        setSsoNotice(true);
        return;
      }
    }
    if (res.kind === "rate_limited") {
      const at = Date.now();
      setNow(at);
      setLimitedUntil(at + res.retryAfter * 1000);
      setError(rateLimitMessage(res.retryAfter));
    } else {
      setError(res.kind === "network" ? NETWORK_MESSAGE : res.kind === "error" ? errorMessage(res.code) : null);
    }
    setAutofillRound((n) => n + 1);
  };

  /** Next: SSO when the domain has it, else this device's passkey, else an emailed code. */
  const submit = async (e?: React.FormEvent, opts?: { code?: boolean }) => {
    e?.preventDefault();
    if (busy || limited) return;
    if (signup) {
      setNamesChecked(true);
      if (!names.ok) {
        if (names.first) firstInput.current?.focus();
        return;
      }
    }
    if (!address) {
      setTouched(true);
      emailInput.current?.focus();
      return;
    }
    // Only one WebAuthn request may be pending: the autofill one goes before anything else.
    stopAutofill();
    setBusy(true);
    setError(null);
    setSsoNotice(false);
    if (!remembered) writeDraft(address);
    // 1. A domain with SSO goes to it (the lookup may still be pending). An enforced one never
    //    gets a code or a passkey prompt; an optional one can ask for the code instead.
    const found = await sso.resolve(address);
    if (found.kind === "match" && (found.match.enforced || !opts?.code)) {
      markPending("sso");
      window.location.assign(found.match.startUrl);
      return;
    }
    // 2. The passkey this device last signed in with.
    if (passkeyFirst) {
      const res = await signInWithPasskey({ mediation: "optional", email: address, next });
      if (res.ok) return signedIn(res, address);
      if (res.code === "passkey_unknown") {
        // Gone from the account: forget the shortcut (no sign-in happened, so keep its "last used")
        // and send a code straight away.
        rememberAccount(address, undefined, remembered?.at);
        setPasskeyFailed(true);
        return sendCode(address);
      }
      // Offline or throttled is not the passkey's fault: say so and keep the passkey route.
      if (res.code === "network_error" || res.code === "rate_limited") {
        setBusy(false);
        setError(passkeyError(res.code));
        focusContinue.current = true;
        return;
      }
      // Cancelled or refused: the next easiest way in is the emailed code, so go straight to it.
      setPasskeyFailed(true);
      return sendCode(address);
    }
    // 3. The email code.
    await sendCode(address);
  };

  const notYou = () => {
    stopAutofill();
    forgetAccount();
    forgetSignIn();
    focusEmail.current = true;
    setRemembered(null);
    setEmail("");
    setTouched(false);
    setError(null);
    setPasskeyFailed(false);
  };

  const errorText = limited ? rateLimitMessage(waitLeft) : error;
  const keepNext = next ? `?${new URLSearchParams({ next })}` : "";
  // Arriving from "Accept invitation": the address has to be the one the invitation names.
  const joining = next?.startsWith("/invite/") === true;
  const ssoName = sso.match?.orgName || "Your organization";
  const layout = signInLayout({ mode, google: Boolean(googleStart), passkeyAutofill: autofillReady, sso: sso.match });

  const notices = ssoNotice ? (
    <SignInNoticeBanner key="sso_required" notice={{ code: "sso_required", ...SIGN_IN_NOTICES.sso_required }} />
  ) : notice ? (
    <SignInNoticeBanner notice={notice} />
  ) : null;
  const problem = errorText ? (
    <p id="si-problem" className="ob-err" role="alert">
      {errorText}
    </p>
  ) : null;

  // A remembered account: Google's chooser. The account is the button; nothing else to pick.
  if (remembered) {
    return (
      <ObShell busy={busy} title="Good to see you" lead="Continue as the account below, or use another.">
        {notices}
        <div className="sx-choose">
          <button type="button" className="sx-pick" onClick={() => submit()} disabled={busy || limited} aria-busy={busy || undefined} data-testid="remembered-account">
            <span className="cp-av cp-av--sm" aria-hidden="true">
              {emailInitials(remembered.email)}
            </span>
            <span className="t">
              <b>{remembered.email}</b>
              <small>Last used {relativeDay(remembered.at)}</small>
            </span>
          </button>
          <button type="button" className="sx-pick" onClick={notYou} disabled={busy}>
            <span className="sx-pick-ic" aria-hidden="true">
              <ObIcon name="user" />
            </span>
            <span className="t">
              <b>Use another account</b>
            </span>
          </button>
        </div>
        {problem}
      </ObShell>
    );
  }

  return (
    <ObShell
      busy={busy}
      title={signup ? "Create your account" : "Sign in to APILens"}
      lead={
        invited ? (
          <>
            Joining <b>{invited.orgName}</b>. Use the address the invitation went to:{" "}
            <b className="ah-mono">{invited.emailMasked}</b>.
          </>
        ) : joining ? (
          "Use the email your invitation was sent to. You’ll come straight back to it."
        ) : signup ? (
          "Your name and work email. It takes under a minute."
        ) : (
          "Enter your work email. We’ll find the fastest way to sign in."
        )
      }
      below={
        signup ? (
          <>
            By continuing you agree to the <a className="cp-link" {...extLink(LINKS.terms)}>Terms</a> and{" "}
            <a className="cp-link" {...extLink(LINKS.privacy)}>Privacy Policy</a>.
          </>
        ) : undefined
      }
      actions={
        <>
          {/* Identifier first: the email and Continue, then the provider below "or". */}
          <BusyButton type="submit" form="si-form" busy={busy} disabled={limited} buttonRef={continueButton}>
            {layout.primary}
          </BusyButton>
          {layout.google && googleStart ? (
            <>
              <div className="ob-or sx-or">or</div>
              <a className="ah-btn ah-btn--secondary au-btn-full sx-provider" href={googleStartHref(googleStart, next)}>
                <GoogleMark />
                Continue with Google
              </a>
            </>
          ) : null}
          {layout.quiet === "email_code" ? (
            <QuietAction onClick={() => submit(undefined, { code: true })} disabled={busy || limited}>
              Email me a code instead
            </QuietAction>
          ) : layout.quiet === "sign_in" ? (
            <QuietAction lead="Already have an account?" href={`/sign-in${keepNext}`}>
              Sign in
            </QuietAction>
          ) : (
            <QuietAction lead="New to APILens?" href={`/sign-up${keepNext}`}>
              Create an account
            </QuietAction>
          )}
        </>
      }
    >
      {notices}
      <form id="si-form" onSubmit={submit} noValidate>
        {signup ? (
          <div className="sx-row2">
            <div className="ob-f">
              <label className="ob-l" htmlFor="su-first">
                First name
              </label>
              <div className={`ob-in${firstErr ? " bad" : ""}`}>
                <input ref={firstInput} id="su-first" name="given-name" autoComplete="given-name" autoFocus value={firstName} onChange={(e) => setFirstName(e.target.value)} aria-invalid={Boolean(firstErr)} aria-describedby={describedBy(firstErr && "su-first-err")} />
              </div>
              {firstErr ? (
                <p id="su-first-err" className="ob-err">
                  {firstErr}
                </p>
              ) : null}
            </div>
            <div className="ob-f">
              <label className="ob-l" htmlFor="su-last">
                Last name
              </label>
              <div className={`ob-in${lastErr ? " bad" : ""}`}>
                <input id="su-last" name="family-name" autoComplete="family-name" value={lastName} onChange={(e) => setLastName(e.target.value)} aria-invalid={Boolean(lastErr)} aria-describedby={describedBy(lastErr && "su-last-err")} />
              </div>
              {lastErr ? (
                <p id="su-last-err" className="ob-err">
                  {lastErr}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
        <div className="ob-f">
          <label className="ob-l" htmlFor="si-email">
            Work email
          </label>
          <div className={`ob-in${bad ? " bad" : ""}`}>
            <input ref={emailInput} id="si-email" name="email" type="email" autoComplete={signup ? "email" : "username webauthn"} autoCapitalize="none" spellCheck={false} autoFocus={!signup} placeholder="you@company.com" value={email} onChange={(e) => setEmail(e.target.value)} onBlur={() => email.trim() && setTouched(true)} aria-invalid={bad} aria-describedby={describedBy(bad && "si-err", showTypo && "si-typo", errorText && "si-problem", sso.match && "si-sso")} />
            {layout.passkeyBadge ? (
              // Says the field's autofill offers passkeys; the browser lists them as you focus it.
              <span className="sx-pk" title="Your passkeys appear as you type">
                <ObIcon name="key" />
                Passkey
              </span>
            ) : null}
          </div>
          {bad ? (
            <p id="si-err" className="ob-err">
              Enter a work email like you@company.com.
            </p>
          ) : null}
          {showTypo ? (
            <p id="si-typo" className="ob-hint plain">
              <span>
                Did you mean{" "}
                <button
                  type="button"
                  className="cp-link"
                  onClick={() => {
                    setEmail(typo);
                    setDismissedTypo(typo);
                    emailInput.current?.focus();
                  }}
                >
                  {typo}
                </button>
                ?
              </span>
            </p>
          ) : null}
          {sso.match ? (
            <p id="si-sso" className="ob-note">
              <ObIcon name="lock" />
              <span>
                <b>{ssoName}</b> signs in with single sign-on. Next takes you there.
              </span>
            </p>
          ) : null}
          {problem}
        </div>
      </form>
    </ObShell>
  );
}

/** Google's "G", in its own colours as Google's sign-in branding asks. */
function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
