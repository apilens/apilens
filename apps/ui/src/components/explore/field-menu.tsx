"use client";

import { type MouseEvent, type ReactNode, useId, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { Icon, type IconName } from "../icons";
import { PopMenu } from "../pop-menu";
import { Tip } from "./tip";

/** One item of a field's menu: a filter, a link or a copy. */
export interface FieldAction {
  label: string;
  run?: () => void;
  href?: string;
  /** A 16px icon before the label (Figma's field menu: filter for "Show only this", x for "Exclude"). */
  icon?: IconName;
  /** An icon of its own in place of `icon` (GitHub's mark for "Open in GitHub"). */
  iconNode?: ReactNode;
  /** The link leaves APILens: it opens in a new tab, without an opener or referrer. */
  external?: boolean;
}

/**
 * The ⋯ menu of a value (#986; Figma 5.1 Explore, Popover/Explore/Field menu 64:3214): a muted
 * "Field · value" header, then Show only this and Exclude (and what else the field offers: Same
 * minute, Open endpoint, …), a rule, and Copy. It shows on hover or focus of its row; on touch
 * screens it is always there. `shown` is the value as people read it (an app's name), else `copy`.
 */
export function FieldMenu({ label, copy, actions, shown }: { label: string; copy?: string; actions: readonly FieldAction[]; shown?: string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const close = () => setOpen(false);
  const stop = (e: MouseEvent) => e.stopPropagation();

  const doCopy = () => {
    // The write starts before the menu closes, inside the click (Safari, lib/clipboard).
    const done = copyText(copy ?? "");
    close();
    done.then((ok) => setSaid(ok ? `Copied ${label}.` : "Couldn’t copy. Your browser blocked the clipboard."));
  };

  return (
    <span className="exa" onClick={stop} onKeyDown={(e) => e.stopPropagation()}>
      <Tip label={copy !== undefined ? `Filter by or copy ${label.toLowerCase()}` : `Filter by ${label.toLowerCase()}`}>
        <button
          ref={trigger}
          type="button"
          className="exa-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`Actions for ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((o) => !o);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="3.5" cy="8" r="1.25" />
            <circle cx="8" cy="8" r="1.25" />
            <circle cx="12.5" cy="8" r="1.25" />
          </svg>
        </button>
      </Tip>
      <span className="ex-sr" role="status">
        {said}
      </span>
      <PopMenu open={open} onClose={close} triggerRef={trigger} label={`Actions for ${label}`} id={`${id}-menu`} align="end" width={220} className="exa-menu">
        {shown ?? copy ? (
          <p className="exa-menu__label">
            {label} · {shown ?? copy}
          </p>
        ) : null}
        {actions.map((a) =>
          a.href ? (
            <a key={a.label} role="menuitem" className="cp-sitem" href={a.href} onClick={close} {...(a.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
              {a.iconNode ?? (a.icon ? <Icon name={a.icon} /> : null)}
              <span className="lb">{a.label}</span>
            </a>
          ) : (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              className="cp-sitem"
              onClick={() => {
                close();
                a.run?.();
              }}
            >
              {a.icon ? <Icon name={a.icon} /> : null}
              <span className="lb">{a.label}</span>
            </button>
          ),
        )}
        {copy !== undefined ? (
          <>
            {actions.length ? <hr /> : null}
            <button type="button" role="menuitem" className="cp-sitem" onClick={doCopy}>
              <Icon name="link" />
              <span className="lb">Copy {label.toLowerCase()}</span>
            </button>
          </>
        ) : null}
      </PopMenu>
    </span>
  );
}
