"use client";

// The one modal `<dialog>` of the product: every dialog and side drawer opens, closes, traps focus
// and gives it back here. Styled by .ah-dialog and .ah-drawer in styles/components.css.
import { type ReactNode, type RefObject, useEffect, useId, useRef } from "react";

export interface DialogProps {
  /** Leave out when the dialog is only rendered while it is open. */
  open?: boolean;
  /** Escape, or a click outside when `dismissable`. */
  onClose: () => void;
  /** Shown as the heading, which labels the dialog. Without it, pass `labelledBy`. */
  title?: string;
  labelledBy?: string;
  describedBy?: string;
  /** Escape and clicks outside do nothing: an action is running, or something must be read first. */
  locked?: boolean;
  /** A click outside closes it. Drawers always do. */
  dismissable?: boolean;
  drawer?: boolean;
  /** What gets focus on opening; defaults to the browser's choice (the first control). */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus returns on closing; defaults to what had focus when it opened. */
  returnFocus?: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
}

export function Dialog({ open = true, onClose, title, labelledBy, describedBy, locked = false, drawer = false, dismissable = drawer, initialFocus, returnFocus, className, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const d = ref.current;
    if (!d || !open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!d.open) d.showModal();
    initialFocus?.current?.focus();
    return () => {
      const back = returnFocus?.current ?? opener;
      if (d.open) d.close();
      if (!back || back === document.body) return;
      back.focus();
      // The opener may still be disabled while its action settles: try for up to two seconds,
      // unless focus has moved on or the dialog opened again.
      let tries = 40;
      const retry = () => {
        if (d.open || !back.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
        back.focus();
        if (--tries > 0) setTimeout(retry, 50);
      };
      retry();
    };
  }, [open, initialFocus, returnFocus]);

  return (
    <dialog
      ref={ref}
      className={`${drawer ? "ah-drawer" : "ah-dialog"}${className ? ` ${className}` : ""}`}
      aria-labelledby={title ? titleId : labelledBy}
      aria-describedby={describedBy}
      // React sends cancel and close up the component tree: stop them reaching a dialog this one was opened from.
      onCancel={(e) => {
        e.stopPropagation();
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        if (!locked) onClose();
      }}
      onClose={(e) => {
        e.stopPropagation();
        // The browser closes a dialog itself on a second Escape: follow it, or reopen when locked.
        if (e.target !== e.currentTarget || !open || e.currentTarget.open) return;
        if (locked) e.currentTarget.showModal();
        else onClose();
      }}
      onMouseDown={(e) => {
        if (dismissable && !locked && e.target === e.currentTarget) onClose();
      }}
    >
      {!open ? null : title ? (
        <div className="ah-dialog__in">
          <h2 id={titleId}>{title}</h2>
          {children}
        </div>
      ) : (
        children
      )}
    </dialog>
  );
}

/** The × of a dialog or drawer. */
export function CloseButton({ onClick, label = "Close" }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" className="ah-x" onClick={onClick} aria-label={label}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" />
      </svg>
    </button>
  );
}
