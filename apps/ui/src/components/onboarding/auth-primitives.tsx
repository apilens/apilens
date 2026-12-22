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
