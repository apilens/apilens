"use client";

import { useId, useRef, useState } from "react";
import { Tip } from "./tip";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";

type Col = { readonly id: string; readonly label: string };

/**
 * Columns, Explore's menu (Popover/Explore/Columns) for a table: tick a column to show or hide it;
 * the `fixed` ones always show. The page remembers `hidden` in this browser.
 */
export function ColumnsToggleMenu<C extends string>({
  fixed,
  columns,
  hidden,
  onHidden,
}: {
  fixed: readonly Col[];
  columns: readonly (Col & { readonly id: C })[];
  hidden: readonly C[];
  onHidden: (next: C[]) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const all = [...fixed.map((c) => ({ ...c, fixed: true })), ...columns.map((c) => ({ ...c, fixed: false }))];
  return (
    <>
      <Tip label="Columns">
        <button ref={trigger} type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" aria-haspopup="dialog" aria-expanded={open} aria-label="Columns" onClick={() => setOpen((o) => !o)}>
          <Icon name="columns" />
          Columns
        </button>
      </Tip>
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="Columns" role="dialog" id={`${id}-pop`} align="end" width={240} className="exm-pop">
        <div className="exm-cols">
          <p className="exm-cols__head" id={`${id}-cols`}>
            Columns
          </p>
          <ul className="exm-cols__list" aria-labelledby={`${id}-cols`}>
            {all.map((c) => (
              <li key={c.id} className={`exm-cols__item${c.fixed ? " is-fixed" : ""}`}>
                <label className="exm-cols__label">
                  <input
                    type="checkbox"
                    checked={c.fixed || !hidden.includes(c.id as C)}
                    disabled={c.fixed}
                    onChange={(e) => onHidden(e.target.checked ? hidden.filter((h) => h !== c.id) : [...hidden, c.id as C])}
                  />
                  <span className="exm-cols__name">{c.label}</span>
                </label>
                {c.fixed ? <span className="exm-cols__note">always on</span> : null}
              </li>
            ))}
          </ul>
          <hr />
          <button type="button" className="exm-cols__reset" onClick={() => onHidden([])}>
            Reset columns
          </button>
        </div>
      </PopMenu>
    </>
  );
}
