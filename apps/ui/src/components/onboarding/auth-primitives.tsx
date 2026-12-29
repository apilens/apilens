"use client";

import Link from "next/link";
import { type ReactNode, type Ref, useRef } from "react";

/**
 * The column's full-width primary button. While `busy` the label stays and a spinner sits beside
 * it; a click while busy, or a second click before the first one's promise settles, does nothing.
 */
export function BusyButton({
  busy = false,
  disabled = false,
  onClick,
  children,
  type = "button",
  form,
  buttonRef,
}: {
  busy?: boolean;
  disabled?: boolean;
  onClick?: () => unknown;
  children: ReactNode;
  type?: "button" | "submit";
  /** The form a submit button outside it submits (the column's actions sit below the form). */
  form?: string;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const pending = useRef(false);
  const click = async () => {
    if (busy || disabled || pending.current) return;
    pending.current = true;
    try {
      await onClick?.();
    } finally {
      pending.current = false;
    }
  };
  const cls = ["ah-btn ah-btn--primary ah-btn--lg", disabled && !busy && "is-disabled", busy && "is-busy"].filter(Boolean).join(" ");
  return (
    <button ref={buttonRef} type={type} form={form} className={cls} onClick={onClick ? click : undefined} disabled={disabled || busy} aria-busy={busy || undefined}>
      {busy ? <span className="sx-spin" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

/**
 * A quiet action on one baseline: a muted lead, then the action in accent ("New to APILens?
 * Create an account"). With `href` the action is a link, with `onClick` a button; with neither,
 * the label shows as muted text (a countdown before the action is available again).
 */
export function QuietAction({
  lead,
  children,
  href,
  onClick,
  disabled,
  busy,
}: {
  lead?: ReactNode;
  children: ReactNode;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  const action = href ? (
    <Link className="cp-link" href={href}>
      {children}
    </Link>
  ) : onClick ? (
    <button type="button" className="cp-link" onClick={onClick} disabled={disabled || busy} aria-busy={busy || undefined}>
      {children}
    </button>
  ) : (
    <span className="t">{children}</span>
  );
  return (
    <p className="sx-quiet">
      {lead ? (
        <>
          <span className="q">{lead}</span>{" "}
        </>
      ) : null}
      {action}
    </p>
  );
}

/** "Continue with Google", the provider button under "or". */
export function GoogleButton({ href }: { href: string }) {
  return (
    <a className="ah-btn ah-btn--secondary au-btn-full sx-provider" href={href}>
      <GoogleMark />
      Continue with Google
    </a>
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
