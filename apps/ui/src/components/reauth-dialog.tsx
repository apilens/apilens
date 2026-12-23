"use client";

// Re-authentication dialog (#803, D12). A sensitive action whose Server Action answers
// `reauth_required` opens it through `useReauth().withReauth(action)`: the user confirms who they
// are (passkey first, then a code from their authenticator app, then a code emailed to them),
// the session cookie gets an access token with a fresh sign-in time, and the action runs again
// once. Closing it changes nothing.
//
// Built on Dialog like ConfirmDialog: labelled, focus trapped, Escape cancels, focus
// returns to the opener. The code field allows paste and password managers. Styled by
// .ah-dialog (styles/components.css) and reauth-dialog.css.
import { type FormEvent, type ReactNode, type RefObject, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type ActionResult,
  type Cancelled,
  type ReauthOptions,
  reauthError,
  reauthOptions,
  reauthWithCode,
  reauthWithPasskey,
  withReauthRetry,
} from "@/lib/reauth";
import { useRetryAfter } from "@/lib/retry-after";
import { CloseButton, Dialog } from "./dialog";
import { Notice } from "./notice";
import "./reauth-dialog.css";

export interface ReauthDialogProps {
  open: boolean;
  /** The user confirmed who they are; the session cookie is already updated. */
  onDone: () => void;
  /** Closed without confirming (Cancel or Escape). */
  onCancel: () => void;
  /** Where focus returns on close; defaults to what had focus when it opened. */
  returnFocus?: RefObject<HTMLElement | null>;
}

type Load = { state: "loading" } | { state: "ready"; options: ReauthOptions } | { state: "error"; message: string };

export function ReauthDialog({ open, onDone, onCancel, returnFocus }: ReauthDialogProps) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [code, setCode] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  // A 429 (too many attempts) counts down here and keeps Confirm disabled until it reaches 0.
  const [wait, startWait] = useRetryAfter(0);
  const [loads, setLoads] = useState(0);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const ids = useId();
  const titleId = `${ids}-t`;
  const bodyId = `${ids}-b`;
  const fieldId = `${ids}-f`;
  const errId = `${ids}-e`;

  const reset = () => {
    setLoad({ state: "loading" });
    setCode("");
    setEmailSent(false);
    setPending(false);
    setError(null);
    setStatus("");
    startWait(0);
  };

  useEffect(() => {
    if (!open) reset();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    reauthOptions({ next: window.location.pathname + window.location.search, signal: ctl.signal }).then((r) => {
      if (ctl.signal.aborted) return;
      if (r.ok) {
        setLoad({ state: "ready", options: r.options });
        if (r.options.emailCodeSent) setEmailSent(true);
      } else {
        setLoad({ state: "error", message: reauthError(r.code, r.retryAfter) ?? "Couldn’t confirm it’s you right now. Try again." });
      }
    });
    return () => ctl.abort();
  }, [open, loads]);

  const options = load.state === "ready" ? load.options : null;
  const has = (m: string) => options?.methods.includes(m as never) === true;
  const codeMethod: "totp" | "email" | null = has("totp") ? "totp" : has("email") && emailSent ? "email" : null;

  const finish = (r: { ok: true } | { ok: false; code: string; retryAfter?: number }) => {
    setPending(false);
    if (r.ok) {
      onDone();
      return;
    }
    if (r.code === "rate_limited" && r.retryAfter) {
      startWait(r.retryAfter);
      setError(null);
      return;
    }
    setError(reauthError(r.code, r.retryAfter));
  };

  const retryLoad = () => {
    setLoad({ state: "loading" });
    setLoads((n) => n + 1);
  };

  const confirmWithPasskey = async () => {
    if (!options?.passkey || pending) return;
    setPending(true);
    setPasskeyBusy(true);
    setError(null);
    const r = await reauthWithPasskey(options.passkey);
    setPasskeyBusy(false);
    finish(r);
  };

  const sendEmail = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    const r = await reauthOptions({ sendEmailCode: true });
    setPending(false);
    if (!r.ok) {
      setError(reauthError(r.code, r.retryAfter));
      return;
    }
    setEmailSent(true);
    setStatus(r.options.emailCodeSent ? "We emailed you a code." : "We already emailed you a code. Check your inbox.");
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!codeMethod || pending || wait > 0) return;
    if (code.trim() === "") {
      setError("Enter the code.");
      return;
    }
    setPending(true);
    setError(null);
    finish(await reauthWithCode(codeMethod, code));
  };

  let content: ReactNode = null;
  if (load.state === "loading") {
    content = (
      <p className="ra__muted" role="status">
        Checking how you can confirm…
      </p>
    );
  } else if (load.state === "error") {
    content = (
      <Notice tone="error" key={loads}>
        {load.message}
      </Notice>
    );
  } else if (options && has("sso") && options.ssoUrl) {
    content = (
      <a className="ah-btn ah-btn--primary ah-btn--sm ra__wide" href={options.ssoUrl}>
        Continue with single sign-on
      </a>
    );
  } else if (options) {
    content = (
      <>
        {has("passkey") && options.passkey ? (
          <button
            type="button"
            className="ah-btn ah-btn--primary ah-btn--sm ra__wide"
            onClick={confirmWithPasskey}
            disabled={pending}
            aria-busy={passkeyBusy || undefined}
          >
            {passkeyBusy ? (
              <>
                <span className="sx-spin" aria-hidden="true" />
                Waiting for your passkey…
              </>
            ) : (
              "Use a passkey"
            )}
          </button>
        ) : null}
        {codeMethod ? (
          <div className="ah-dialog__field">
            <label htmlFor={fieldId} className="ah-dialog__label">
              {codeMethod === "totp"
                ? has("passkey")
                  ? "Or enter a code from your authenticator app"
                  : "Code from your authenticator app"
                : "Code from the email we sent you"}
            </label>
            <div className={`ob-in${error || wait > 0 ? " bad" : ""}`}>
              <input
                id={fieldId}
                name="code"
                value={code}
                inputMode="numeric"
                autoComplete="one-time-code"
                spellCheck={false}
                autoFocus={!has("passkey")}
                disabled={pending}
                onChange={(e) => {
                  setCode(e.target.value);
                  setError(null);
                }}
                aria-invalid={error !== null || wait > 0}
                aria-describedby={error || wait > 0 ? errId : undefined}
              />
            </div>
          </div>
        ) : has("email") ? (
          <button type="button" className={`ah-btn ah-btn--sm ra__wide${has("passkey") ? " ah-btn--ghost" : " ah-btn--primary"}`} onClick={sendEmail} disabled={pending}>
            Email me a code
          </button>
        ) : null}
      </>
    );
  }

  return (
    <Dialog open={open} onClose={onCancel} labelledBy={titleId} describedBy={bodyId} returnFocus={returnFocus} className="ra">
        <form className="ah-dialog__in" onSubmit={submit} noValidate>
          <div className="ah-dialog__top">
            <h2 id={titleId}>
              Confirm it’s you
            </h2>
            <CloseButton onClick={onCancel} />
          </div>
          <div id={bodyId} className="ah-dialog__p">
            <p>This change needs a recent sign-in. Confirm who you are to continue; you stay signed in.</p>
          </div>
          <div className="ra__methods">{content}</div>
          {error || wait > 0 ? (
            <p id={errId} className="ob-err" role="alert">
              {wait > 0 ? `Too many attempts. Try again in ${wait} ${wait === 1 ? "second" : "seconds"}.` : error}
            </p>
          ) : null}
          <p className="ra__muted" role="status" aria-live="polite">
            {status}
          </p>
          <div className="ah-dialog__foot">
            <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onCancel}>
              Cancel
            </button>
            {codeMethod ? (
              <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending || wait > 0}>
                Confirm
              </button>
            ) : load.state === "error" ? (
              <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={retryLoad}>
                Try again
              </button>
            ) : null}
          </div>
        </form>
    </Dialog>
  );
}

/**
 * `withReauth(action)` runs a Server Action and, when it answers `reauth_required`, shows the
 * dialog and runs it again once the user confirmed (see `withReauthRetry`). Render `dialog`.
 */
export function useReauth(): {
  withReauth: <T extends ActionResult>(action: () => Promise<T>) => Promise<T | Cancelled>;
  dialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  // A ref, not state: withReauth runs inside a transition, whose state updates would not commit
  // until the action finished.
  const returnFocus = useRef<HTMLElement | null>(null);
  const resolver = useRef<((confirmed: boolean) => void) | null>(null);
  // The last control that had focus: a submit button may already have lost it (disabled while
  // its action runs, or never focused by a click in some browsers) when withReauth is called.
  const lastFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const track = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement) lastFocused.current = e.target;
    };
    document.addEventListener("focusin", track);
    return () => document.removeEventListener("focusin", track);
  }, []);

  const settle = useCallback((confirmed: boolean) => {
    setOpen(false);
    resolver.current?.(confirmed);
    resolver.current = null;
  }, []);

  const confirm = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        resolver.current?.(false);
        resolver.current = resolve;
        setOpen(true);
      }),
    [],
  );

  const withReauth = useCallback(
    <T extends ActionResult>(action: () => Promise<T>) => {
      // The control that started the action, before a pending state disables it.
      const active = document.activeElement;
      returnFocus.current = active instanceof HTMLElement && active !== document.body ? active : lastFocused.current;
      return withReauthRetry(action, confirm);
    },
    [confirm],
  );

  return {
    withReauth,
    dialog: <ReauthDialog open={open} returnFocus={returnFocus} onDone={() => settle(true)} onCancel={() => settle(false)} />,
  };
}
