"use client";

// The "…" menu of actions on one row or card (apps, members, API keys). Opening it focuses the
// first action; arrow keys, Home and End move; picking one gives focus back to the button, so a
// dialog it opens returns there. Styled by .ah-more in styles/components.css.
import { type KeyboardEvent, type ReactNode, useCallback, useId, useRef, useState } from "react";
import { PopMenu } from "./pop-menu";

export interface RowAction {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Why it is disabled, on hover. */
  title?: string;
}

const enabled = (el: Element) => [...el.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
const focusFirst = (el: HTMLDivElement | null) => {
  if (el) enabled(el)[0]?.focus();
};

function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  const items = enabled(e.currentTarget);
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key];
  if (next === undefined || items.length === 0) return;
  e.preventDefault();
  items.at(next % items.length)?.focus();
}

export function RowMenu({ label, actions, disabled = false, describedBy, note, className }: { label: string; actions: RowAction[]; disabled?: boolean; describedBy?: string; note?: ReactNode; className?: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`ah-more${className ? ` ${className}` : ""}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="3" cy="8" r="1.4" />
          <circle cx="8" cy="8" r="1.4" />
          <circle cx="13" cy="8" r="1.4" />
        </svg>
      </button>
      <PopMenu open={open} onClose={close} triggerRef={trigger} label={label} align="end" id={id}>
        <div ref={focusFirst} onKeyDown={moveFocus}>
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              className={`cp-sitem${a.danger ? " ah-more__danger" : ""}`}
              disabled={a.disabled}
              title={a.title}
              onClick={() => {
                close();
                trigger.current?.focus();
                a.onSelect();
              }}
            >
              <span className="lb">{a.label}</span>
            </button>
          ))}
          {note ? <p className="ah-more__note">{note}</p> : null}
        </div>
      </PopMenu>
    </>
  );
}
