"use client";

import Link from "next/link";
import { type ReactNode, type Ref, useRef, useState } from "react";
import { ObIcon } from "./ob";

export type NoticeTone = "info" | "warn" | "error";

/**
 * A message above an auth form: info, warn or error. Errors are announced at once
 * (`role="alert"`), the others politely. With `onDismiss` (or `dismissible`) it carries a ×
 * that hides it and then calls `onDismiss`.
 */
export function Notice({
  tone = "info",
  children,
  dismissible,
  onDismiss,
  code,
}: {
  tone?: NoticeTone;
  children: ReactNode;
  dismissible?: boolean;
  onDismiss?: () => void;
  /** Kept on `data-code` so a page can tell which notice is up. */
  code?: string;
}) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  const closable = dismissible || Boolean(onDismiss);
  return (
    <div className={`ob-notice ob-notice--${tone}`} role={tone === "error" ? "alert" : "status"} data-code={code}>
      <ObIcon name={tone === "info" ? "info" : "warn"} />
      <p>{children}</p>
      {closable ? (
        <button
          type="button"
          className="ob-notice-x"
          aria-label="Dismiss"
          onClick={() => {
            setOpen(false);
            onDismiss?.();
          }}
        >
          <svg className="ob-ic" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}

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
