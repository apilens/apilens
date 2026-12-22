"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  type PasskeyResult,
  conditionalMediationAvailable,
  immediatePasskeysAvailable,
  confirmPasskeyAccount,
  passkeyError,
  passkeysSupported,
  signInWithPasskey,
} from "@/lib/auth/passkeys";
import { LINKS, extLink } from "@/lib/links";
import { rateLimitMessage, startEmail, startProblem } from "@/lib/email-start";
import { useRetryAfter } from "@/lib/retry-after";
import { entryEmailError, entryTypo, isEntryEmail } from "@/lib/entry-email";
import { writeEntryDraft, readEntryDraft } from "@/lib/entry-draft";
import { entryHref } from "@/lib/entry-links";
import { googleStartHref } from "@/lib/google-sign-in";
import {
  type RememberedAccount,
  canRemoveAccounts,
  fitsMaskedEmail,
  forgetAccount,
  readRememberedAccounts,
  relativeDay,
  rememberAccount,
  rememberPasskeySignIn,
} from "@/lib/remembered-account";
import { SIGN_IN_NOTICES, type SignInNotice } from "@/lib/sign-in-notice";
import { clearPending, markPending, rememberSignIn } from "@/lib/last-signin";
import { sameAddress, ssoOrgName, ssoRequiredMatch } from "@/lib/sso";
import type { InvitedHint } from "@/lib/invited-hint";
import { leaveFlow } from "@/lib/leave-flow";
import {
  PASSKEY_NOTICES,
  type PasskeyNotice,
  accountMismatch,
  afterPasskey,
  continueRoute,
  passkeyFirst,
  pickStatus,
  ssoPasskeyNotice,
} from "@/lib/passkey-sign-in";
import { showsOr, signInLayout } from "@/lib/sign-in-layout";
import { checkNames } from "@/lib/sign-up-names";
import { BusyButton, QuietAction } from "./auth-primitives";
import { Notice } from "../notice";
import { ObIcon, ObShell, describedBy } from "./ob";
import { PasskeyMismatch } from "./passkey-mismatch";
import { SignInNoticeBanner } from "./sign-in-notice";
import { useSSOLookup } from "./sso";

const valid = isEntryEmail;

/**
 * Identifier first (Figma 78:557): one work email and Continue, and APILens picks the way in,
 * with no list of methods to choose from. Google sits below "or" when it is configured. `/sign-in`
 * asks for the code with the `signin` intent (an address with no account is emailed an offer to
 * sign up instead, so the answer never says which addresses have accounts); `/sign-up` uses
 * `signup`.
 *
 *   1. A domain with SSO goes to that SSO. Enforced, it is the only way; optional, "Email me a
 *      code instead" stays as the quiet action.
 *   2. An account this device last signed in to with a passkey gets the passkey prompt (K4), from
 *      the chooser or typed. Cancelled or refused, nothing has been sent: the page says so and
 *      offers "Email me a code" or "Try the passkey again" (K5). No code is ever sent while, or
 *      because, a passkey prompt was open.
 *   3. Everyone else gets a 6-digit code by email.
 *
 * Any account's passkey on this device (or a phone, a security key) is one press away: "Sign in
 * with a passkey" below "or", and the email field's autofill (conditional mediation). A
 * remembered account shows as Google's account chooser instead of the field. `next` is where to land; `notice` (from `?error=`/`?reason=`) sits above.
 */
export function SignIn({
  mode = "signin",
  next,
  notice,
  invited,
  googleStart,
  email: prefill,
}: {
  mode?: "signin" | "signup";
  next?: string;
  notice?: SignInNotice | null;
  /** Who the invitation in `next` is for, resolved on the server (lib/invited-hint.ts). */
  invited?: InvitedHint;
  /** Identity's Google start URL when Google sign-in is configured (lib/google-start.ts). */
  googleStart?: string;
  /** The address to start with (`?email=`, lib/entry-links.ts): the field shows, filled in (G8). */
  email?: string;
}) {
  const router = useRouter();
  // Read after mount: the server render (and a blocked store) shows the email field.
  const [accounts, setAccounts] = useState<RememberedAccount[]>([]);
  // "Use another account", or an address handed over (G8): the email field instead of the chooser.
  const [useField, setUseField] = useState(Boolean(prefill));
  // The chooser row picked last, for its status line.
  const [picked, setPicked] = useState<string | null>(null);
  // E2: the chooser in "Remove an account" mode.
  const [removing, setRemoving] = useState(false);
  // False until the device has been read: the autofill request waits, so a remembered account
  // never starts (and at once cancels) one.
  const [deviceRead, setDeviceRead] = useState(false);
  const [email, setEmail] = useState(prefill ?? "");
  useEffect(() => {
    // Landing here means any earlier sign-in ended (finished, failed or abandoned).
    clearPending();
    // Creating an account always shows the form, never the remembered-account chooser.
    let list = mode === "signup" ? [] : readRememberedAccounts();
    // From an invitation, never offer an account the invitation isn't for.
    if (invited) list = list.filter((a) => fitsMaskedEmail(a.email, invited.emailMasked));
    setAccounts(list);
    // Back from Verify (G8): the address typed before Continue, in the field, over the chooser.
    const draft = readEntryDraft();
    if (draft || list.length === 0) setEmail((typed) => typed || draft);
    if (draft) setUseField(true);
    setDeviceRead(true);
  }, []);
  const [touched, setTouched] = useState(false);
  // Sign up's names (87:1008); checked when Create account is pressed.
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [namesChecked, setNamesChecked] = useState(false);
  const firstInput = useRef<HTMLInputElement | null>(null);
  // G7: the address sign up was told already has an account (D1), while it is in the field.
  const [existing, setExisting] = useState<string | null>(null);
  // Read by the autofill request, which starts before the box can change.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A5: seconds left of a 429; Continue stays disabled until it reaches zero.
  const [waitLeft, startWait] = useRetryAfter(0);
  const [dismissedTypo, setDismissedTypo] = useState<string | null>(null);
  // The chooser (76:134, E1) while the device remembers an account and nobody asked for the field.
  const chooser = accounts.length > 0 && !useField;
  const signup = mode === "signup";
  const emailErr = chooser ? null : entryEmailError(email, touched);
  const accountExists = signup && existing !== null && sameAddress(existing, email);
  const bad = emailErr !== null || accountExists;
  const names = checkNames({ first: firstName, last: lastName });
  const firstErr = signup && namesChecked ? names.first : null;
  const lastErr = signup && namesChecked ? names.last : null;
  // The typed address once it is valid (a chooser row passes its own to submit).
  const address = !chooser && valid(email) ? email.trim() : null;
  const sso = useSSOLookup(address, next);
  // B2: the address identity refused with sso_required. Its notice stays up while that address
  // is in the field, and goes once the address changes.
  const [ssoRefused, setSsoRefused] = useState<string | null>(null);
  // Passkeys: assumed until the browser proves it has no WebAuthn (most do, so no layout shift).
  const [passkeys, setPasskeys] = useState(true);
  // Chrome 149+: Continue can ask whether a passkey is stored on this device (Immediate UI mode).
  const [immediate, setImmediate] = useState(false);
  useEffect(() => {
    let live = true;
    void immediatePasskeysAvailable().then((yes) => live && setImmediate(yes));
    return () => {
      live = false;
    };
  }, []);
  // "Sign in with a passkey" is waiting on the browser's sheet.
  const [keyBusy, setKeyBusy] = useState(false);
  // The notice over the field after a cancelled passkey sheet (K3, K5), with a key to show it afresh.
  const [passkeyNotice, setPasskeyNotice] = useState<{ kind: PasskeyNotice; key: number } | null>(null);
  const showNotice = (kind: PasskeyNotice | undefined) => {
    if (kind) setPasskeyNotice((n) => ({ kind, key: (n?.key ?? 0) + 1 }));
  };
  // K5: the address whose passkey prompt (from Continue) did not sign in; while it is in the field
  // the primary is "Email me a code" and `again` offers that passkey once more.
  const [cancelled, setCancelled] = useState<{ email: string; again: boolean } | null>(null);
  // K6: the typed address and the other account whose passkey was picked; nobody is signed in
  // until the person chooses.
  const [mismatch, setMismatch] = useState<{ typed: string; account: string } | null>(null);
  // K7: the account identity refused a passkey for, its domain enforcing SSO. Its notice stays up
  // while that address is in the field.
  const [ssoPasskey, setSsoPasskey] = useState<string | null>(null);
  /** K7: SSO, not a passkey, for `account`: the field shows it and Continue goes to SSO. */
  const refusedForSSO = (res: { email?: string; startUrl?: string }, fallback?: string): boolean => {
    const account = res.email ?? fallback;
    const required = ssoRequiredMatch(res.startUrl);
    if (!account || !required) return false;
    sso.remember(account, required);
    setSsoPasskey(account);
    setUseField(true);
    setEmail(account);
    setError(null);
    return true;
  };
  // Set once a passkey attempt the user made did not sign them in: Continue then sends a code.
  const [passkeyFailed, setPasskeyFailed] = useState(false);
  // What a chooser row is waiting on, for its second line (C2, C3).
  const [pending, setPending] = useState<"passkey" | "code" | null>(null);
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

  const typo = chooser ? null : entryTypo(email, dismissedTypo);
  const showTypo = typo !== null;

  const limited = waitLeft > 0;

  const signedIn = (res: Extract<PasskeyResult, { ok: true }>, fallbackEmail?: string) => {
    const who = res.email ?? fallbackEmail;
    if (who) {
      rememberPasskeySignIn(who, res.onDevice === true);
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
    if (!deviceRead || chooser || mode === "signup") return;
    const ctl = new AbortController();
    autofill.current = ctl;
    void (async () => {
      if (!(await conditionalMediationAvailable()) || ctl.signal.aborted) return;
      const res = await signInWithPasskey({ mediation: "conditional", signal: ctl.signal, next });
      if (ctl.signal.aborted) return;
      if (res.ok) return signedIn(res);
      // A passkey picked for an account whose domain enforces SSO (K7).
      if (res.code === "sso_required" && refusedForSSO(res)) return;
      // Only a passkey the user picked from the autofill (unknown, or it failed) says anything and
      // is offered again (C4, C5). Any other failure (most likely the options call: offline, rate
      // limited) is no news to someone who has not done anything yet, Continue works without it,
      // and re-arming at once would just repeat it; the next failed Continue offers autofill again.
      const step = afterPasskey(res.code, "autofill");
      if (step.rearm) {
        setError(step.message);
        setPasskeyFailed(true);
        setAutofillRound((n) => n + 1);
      }
    })();
    return () => ctl.abort();
    // signedIn only closes over the router, so it is not a dependency.
  }, [deviceRead, chooser, next, autofillRound]);

  // "Use another account" puts the cursor in the (empty) field; a passkey that did not sign in
  // puts it on Continue, which now sends the code.
  useEffect(() => {
    if (!chooser && focusEmail.current) {
      focusEmail.current = false;
      emailInput.current?.focus();
    }
  }, [chooser]);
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
    setPending(null);
    if (res.kind === "error" && res.code === "sso_required") {
      const required = ssoRequiredMatch(res.startUrl);
      if (required) {
        sso.remember(address, required);
        setSsoRefused(address);
        return;
      }
    }
    // D1: sign up for an address with an account offers sign in instead, with the address kept.
    if (res.kind === "error" && res.code === "account_exists") {
      setExisting(address);
      setAutofillRound((n) => n + 1);
      return;
    }
    const problem = startProblem(res);
    if ("wait" in problem) {
      setError(null);
      startWait(problem.wait);
    } else {
      setError(problem.text);
    }
    setAutofillRound((n) => n + 1);
  };

  /**
   * Next: SSO when the domain has it, else this device's passkey, else an emailed code. `account`
   * is the chooser row picked; without it, the typed address.
   */
  const submit = async (e?: React.FormEvent, opts?: { code?: boolean; account?: RememberedAccount; passkeyAgain?: boolean }) => {
    e?.preventDefault();
    if (busy || limited) return;
    const remembered = opts?.account ?? null;
    const address = remembered ? remembered.email : !chooser && valid(email) ? email.trim() : null;
    // K5's primary is "Email me a code" for the address whose passkey was just cancelled.
    const codeNow = opts?.code === true || (!opts?.passkeyAgain && cancelled !== null && address !== null && sameAddress(cancelled.email, address));
    // Continue's passkey step (K4): only for an account this device last signed in to with one,
    // picked from the chooser or typed. Device memory only, so Continue reveals nothing.
    const withPasskey =
      address && !codeNow
        ? passkeyFirst(address, remembered ? [remembered] : accounts, { supported: passkeys, failed: passkeyFailed && !opts?.passkeyAgain })
        : null;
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
    setPasskeyNotice(null);
    setCancelled(null);
    if (!remembered) writeEntryDraft(address);
    // 1. A domain with SSO goes to it (the lookup may still be pending). An enforced one never
    //    gets a code or a passkey prompt; an optional one can ask for the code instead.
    const found = await sso.resolve(address);
    if (found.kind === "match" && (found.match.enforced || !codeNow)) {
      markPending("sso");
      window.location.assign(found.match.startUrl);
      return;
    }
    // 2. The passkey this device last signed in with.
    if (withPasskey) {
      setPending("passkey");
      const res = await signInWithPasskey({ mediation: "optional", email: address, typed: address, next });
      if (res.ok) return signedIn(res, address);
      setBusy(false);
      setPending(null);
      const other = accountMismatch(res, address);
      if (other) return setMismatch(other);
      if (res.code === "sso_required" && refusedForSSO(res, address)) return;
      const step = afterPasskey(res.code, "prompt");
      setError(step.message);
      showNotice(step.notice);
      // Gone from the account (C4): forget the shortcut (no sign-in happened, so keep its "last used").
      if (step.forget) rememberAccount(address, undefined, withPasskey.at);
      // Cancelled or refused (K5): nothing was sent. The person picks the code or the passkey
      // again, on the field with the address in it (a chooser row opens the field too).
      if (step.codeFirst) {
        setCancelled({ email: address, again: step.retry === true });
        if (remembered) {
          setUseField(true);
          setEmail(address);
        }
      }
      if (step.rearm) setAutofillRound((n) => n + 1);
      // Offline or throttled (C6) keeps the passkey route on Continue.
      focusContinue.current = true;
      return;
    }
    // 3. Chrome 149+: a passkey stored on this device, for any account (the browser's dialog
    //    shows only when there is one). Refused or dismissed, the code follows straight away.
    if (continueRoute({ remembered: false, immediate, codeNow, signup, failed: passkeyFailed }) === "check") {
      const res = await signInWithPasskey({ mediation: "immediate", typed: address, next });
      if (res.ok) return signedIn(res, address);
      const other = accountMismatch(res, address);
      if (other) {
        setBusy(false);
        return setMismatch(other);
      }
      if (res.code === "sso_required") {
        setBusy(false);
        if (refusedForSSO(res, address)) return;
        setBusy(true);
      }
    }
    // 4. The email code.
    setPending("code");
    await sendCode(address);
  };

  /**
   * "Sign in with a passkey" (78:557): a discoverable request with no email, so the browser's
   * sheet lists every account's passkey on this device, plus a phone or a security key.
   */
  const passkeyButton = async () => {
    if (busy || keyBusy || limited) return;
    // K5's "Try the passkey again": that account's passkey, as Continue opened it.
    if (layout.passkeyLabel === "Try the passkey again") return submit(undefined, { passkeyAgain: true });
    stopAutofill();
    setKeyBusy(true);
    setError(null);
    setPasskeyNotice(null);
    // The typed address (if any) goes along: another account's passkey asks first (K6).
    const typed = !chooser && valid(email) ? email.trim() : undefined;
    const res = await signInWithPasskey({ mediation: "optional", next, typed });
    if (res.ok) return signedIn(res);
    setKeyBusy(false);
    const other = accountMismatch(res, typed);
    if (other) return setMismatch(other);
    if (res.code === "sso_required" && refusedForSSO(res, typed)) return;
    // Nothing was sent and no attempt was used (K3): one quiet line, the email field keeps focus,
    // and the email, the button and the field's autofill all stay open.
    const step = afterPasskey(res.code, "button");
    setError(step.message);
    showNotice(step.notice);
    if (step.rearm) setAutofillRound((n) => n + 1);
    emailInput.current?.focus();
  };

  /** K6 "Continue as …": the passkey's account, parked by the verify route. */
  const confirmOther = async () => {
    if (!mismatch || busy) return;
    setBusy(true);
    const res = await confirmPasskeyAccount();
    if (res.ok) return signedIn(res, mismatch.account);
    // Timed out or already used: back to the field, where the passkey can be tried again.
    setBusy(false);
    setMismatch(null);
    setError(passkeyError(res.code));
    setAutofillRound((n) => n + 1);
  };

  /** K6 "Email … a code instead": the typed address gets its code, the passkey is dropped. */
  const codeInstead = async () => {
    if (!mismatch || busy) return;
    const typed = mismatch.typed;
    setBusy(true);
    setPending("code");
    setMismatch(null);
    writeEntryDraft(typed);
    await sendCode(typed);
  };

  /** "Use another account": the empty field; the remembered accounts stay on this device. */
  const useAnother = () => {
    stopAutofill();
    focusEmail.current = true;
    setUseField(true);
    setEmail("");
    setTouched(false);
    setError(null);
    setPasskeyFailed(false);
  };

  /** E2: forgets `account` on this device only; the account itself is untouched. */
  const remove = (account: RememberedAccount) => {
    forgetAccount(account.email);
    const left = accounts.filter((a) => !sameAddress(a.email, account.email));
    setAccounts(left);
    if (left.length === 0) {
      // Nothing left to choose: the field, ready to type in.
      focusEmail.current = true;
      setRemoving(false);
    }
  };

  const pick = (account: RememberedAccount) => {
    setPicked(account.email);
    void submit(undefined, { account });
  };

  const errorText = limited ? rateLimitMessage(waitLeft) : error;
  const keepNext = next ? `?${new URLSearchParams({ next })}` : "";
  // Arriving from "Accept invitation": the address has to be the one the invitation names.
  const joining = next?.startsWith("/invite/") === true;
  const ssoName = sso.match ? ssoOrgName(sso.match) : "";
  // The address on screen: the picked chooser row, else the typed one.
  const shown = chooser ? picked : address;
  const ssoNotice = ssoRefused !== null && shown !== null && sameAddress(ssoRefused, shown);
  const ssoPasskeyShown = ssoPasskey !== null && shown !== null && sameAddress(ssoPasskey, shown);
  const passkeyCancelled = cancelled && address && sameAddress(cancelled.email, address) ? { again: cancelled.again } : null;
  const layout = signInLayout({ mode, google: Boolean(googleStart), passkeys, sso: sso.match, passkeyCancelled, passkeyRefusedForSSO: ssoPasskeyShown });

  const notices = ssoPasskeyShown && ssoPasskey ? (
    <Notice key="sso_passkey" tone="error" code="sso_required" onDismiss={() => setSsoPasskey(null)}>
      {ssoPasskeyNotice(sso.match ? ssoOrgName(sso.match) : "Your organization", ssoPasskey)}
    </Notice>
  ) : passkeyNotice ? (
    <Notice key={`pk-${passkeyNotice.key}`} code={passkeyNotice.kind} onDismiss={() => setPasskeyNotice(null)}>
      {PASSKEY_NOTICES[passkeyNotice.kind]}
    </Notice>
  ) : ssoNotice ? (
    <SignInNoticeBanner key="sso_required" notice={{ code: "sso_required", ...SIGN_IN_NOTICES.sso_required }} />
  ) : notice ? (
    <SignInNoticeBanner notice={notice} />
  ) : null;
  const problem = errorText ? (
    <p id="si-problem" className="ob-err" role="alert">
      {errorText}
    </p>
  ) : null;

  // Remembered accounts: Google's chooser (76:134, E1). Each account is a button, newest first;
  // a notice sits above the list (E3) and a problem or the 429 countdown under it (C6, E4).
  // K6: never switch accounts silently.
  if (mismatch) {
    return (
      <PasskeyMismatch
        typed={mismatch.typed}
        account={mismatch.account}
        busy={busy ? (pending === "code" ? "code" : "confirm") : null}
        onConfirm={confirmOther}
        onCode={codeInstead}
        onBack={() => setMismatch(null)}
      />
    );
  }

  if (chooser && removing) {
    return (
      <ObShell title="Remove an account" lead="APILens forgets it on this device. The account itself doesn’t change.">
        <div className="sx-choose">
          {accounts.map((account) => (
            <button key={account.email} type="button" className="sx-pick" onClick={() => remove(account)} aria-label={`Remove ${account.email} from this device`}>
              <span className="sx-pick-av" aria-hidden="true">
                <ObIcon name="close" />
              </span>
              <span className="t">
                <b>{account.email}</b>
                <small>Last used {relativeDay(account.at)}</small>
              </span>
              <span className="sx-pick-go" aria-hidden="true">
                <ObIcon name="chev" />
              </span>
            </button>
          ))}
        </div>
        <QuietAction onClick={() => setRemoving(false)}>Done</QuietAction>
      </ObShell>
    );
  }

  if (chooser) {
    return (
      <ObShell busy={busy} title="Good to see you" lead="Continue as the account below, or use another.">
        {notices}
        <div className="sx-choose">
          {accounts.map((account) => {
            const mine = picked !== null && sameAddress(picked, account.email);
            return (
              <button key={account.email} type="button" className="sx-pick" onClick={() => pick(account)} disabled={busy || limited} aria-busy={(busy && mine) || undefined} data-testid="remembered-account">
                <span className="sx-pick-av" aria-hidden="true">
                  <ObIcon name="user" />
                </span>
                <span className="t">
                  <b>{account.email}</b>
                  <small>{pickStatus(mine ? pending : null, relativeDay(account.at))}</small>
                </span>
                <span className="sx-pick-go" aria-hidden="true">
                  <ObIcon name="chev" />
                </span>
              </button>
            );
          })}
          <button type="button" className="sx-pick" onClick={useAnother} disabled={busy}>
            <span className="sx-pick-av" aria-hidden="true">
              <ObIcon name="userPlus" />
            </span>
            <span className="t">
              <b>Use another account</b>
            </span>
            <span className="sx-pick-go" aria-hidden="true">
              <ObIcon name="chev" />
            </span>
          </button>
        </div>
        {problem}
        {canRemoveAccounts(accounts) ? (
          <QuietAction onClick={() => setRemoving(true)} disabled={busy}>
            Remove an account from this device
          </QuietAction>
        ) : null}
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
          {/* Identifier first: the email and Continue, then a passkey and the provider below "or". */}
          <BusyButton type="submit" form="si-form" busy={busy} disabled={limited || keyBusy} buttonRef={continueButton}>
            {layout.primary}
          </BusyButton>
          {showsOr(layout) ? <div className="ob-or sx-or">or</div> : null}
          {layout.passkey ? (
            <button type="button" className={`ah-btn ah-btn--secondary au-btn-full sx-provider${keyBusy ? " is-busy" : ""}`} onClick={passkeyButton} disabled={busy || keyBusy || limited} aria-busy={keyBusy || undefined}>
              {keyBusy ? <span className="sx-spin" aria-hidden="true" /> : <ObIcon name="key" />}
              {layout.passkeyLabel}
            </button>
          ) : null}
          {layout.google && googleStart ? (
            <a className="ah-btn ah-btn--secondary au-btn-full sx-provider" href={googleStartHref(googleStart, next)}>
              <GoogleMark />
              Continue with Google
            </a>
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
            <input ref={emailInput} id="si-email" name="email" type="email" autoComplete={signup ? "email" : "username webauthn"} autoCapitalize="none" spellCheck={false} autoFocus={!signup} placeholder="you@company.com" value={email} onChange={(e) => setEmail(e.target.value)} onBlur={() => email.trim() && setTouched(true)} aria-invalid={bad} aria-describedby={describedBy(bad && "si-err", showTypo && "si-typo", errorText && "si-problem", sso.match && !ssoPasskeyShown && "si-sso")} />
          </div>
          {emailErr ? (
            <p id="si-err" className="ob-err">
              {emailErr}
            </p>
          ) : accountExists ? (
            <p id="si-err" className="ob-err">
              You already have an account.{" "}
              <Link className="cp-link" href={entryHref("/sign-in", { email: email.trim(), next })}>
                Sign in instead
              </Link>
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
                    if (!typo) return;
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
          {sso.match && !ssoPasskeyShown ? (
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
