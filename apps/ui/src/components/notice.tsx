"use client";

import { type ReactNode, useState } from "react";
import { ObIcon, type ObIconName } from "./onboarding/ob";

export type NoticeTone = "info" | "success" | "warn" | "error";

const ICONS: Record<NoticeTone, ObIconName> = { info: "info", success: "done", warn: "warn", error: "warn" };

/**
 * The one inline message of the product: info, success, warn or error (Figma 3.11 Notice; styled by
 * `.ob-notice` in app.css). Errors are announced at once (`role="alert"`), the others politely;
 * text that is part of the page rather than news, such as "you can only view this", is a `note`.
 * With `onDismiss` (or `dismissible`) it carries a × that hides it and then calls `onDismiss`.
 */
export function Notice({
  tone = "info",
  icon = ICONS[tone],
  title,
  titleId,
  children,
  action,
  dismissible,
  onDismiss,
  code,
  role = tone === "error" ? "alert" : "status",
  className,
}: {
  tone?: NoticeTone;
  icon?: ObIconName;
  title?: ReactNode;
  /** The title's id; it names the notice, for `role="region"`. */
  titleId?: string;
  children: ReactNode;
  /** A button under the message. */
  action?: ReactNode;
  dismissible?: boolean;
  onDismiss?: () => void;
  /** Kept on `data-code` so a page can tell which notice is up. */
  code?: string;
  role?: "alert" | "status" | "note" | "region";
  /** Placement only (margins); the look belongs to the notice. */
  className?: string;
}) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  const closable = dismissible || Boolean(onDismiss);
  return (
    <div className={`ob-notice ob-notice--${tone}${className ? ` ${className}` : ""}`} role={role} aria-labelledby={titleId} data-code={code}>
      <ObIcon name={icon} />
      <div className="ob-notice__body">
        {title ? (
          <h2 id={titleId} className="ob-notice__title">
            {title}
          </h2>
        ) : null}
        {children}
        {action ? <div className="ob-notice__action">{action}</div> : null}
      </div>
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
          <ObIcon name="close" />
        </button>
      ) : null}
    </div>
  );
}
