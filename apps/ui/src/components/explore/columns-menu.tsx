"use client";

import { type DragEvent, type KeyboardEvent, useId, useRef, useState } from "react";
import { type ColumnId, type ColumnPrefs, DEFAULT_PREFS, columnDef, isShown, moveColumn } from "@/lib/explore-columns";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { Tip } from "./tip";

/** Columns that never hide: the table always has a time and a path. */
const FIXED: ReadonlySet<ColumnId> = new Set(["time", "path"]);

/**
 * The Columns menu (#1052; Figma 5.1 Explore, Popover/Explore/Columns): show or hide each column,
 * find one by name, drag a column (or Alt+↑/↓) to reorder, pick the row Density, Reset columns
 * (⌘U). Remembered in this browser. A column that hides itself because the loaded rows leave it
 * empty says so; Time and Endpoint are always on.
 */
export function ColumnsMenu({ prefs, auto, onPrefs }: { prefs: ColumnPrefs; auto: ReadonlySet<ColumnId>; onPrefs: (p: ColumnPrefs) => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [dragging, setDragging] = useState<ColumnId | null>(null);

  const list = prefs.order.filter((c) => columnDef(c).label.toLowerCase().includes(search.trim().toLowerCase()));
  const move = (c: ColumnId, to: number) => onPrefs({ ...prefs, order: moveColumn(prefs.order, c, to) });

  const onDrop = (e: DragEvent<HTMLLIElement>, target: ColumnId) => {
    e.preventDefault();
    if (dragging && dragging !== target) move(dragging, prefs.order.indexOf(target));
    setDragging(null);
  };
  const onKey = (e: KeyboardEvent<HTMLLIElement>, c: ColumnId) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    move(c, prefs.order.indexOf(c) + (e.key === "ArrowUp" ? -1 : 1));
  };

  return (
    <>
      {/* Figma 5.1 Final · Explore: a 26px toolbar button, the columns icon and its label. */}
      <Tip label="Columns">
        <button
          ref={trigger}
          type="button"
          className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="Columns"
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="columns" />
          Columns
        </button>
      </Tip>
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="Columns" role="dialog" id={`${id}-pop`} align="end" width={260} className="exm-pop">
        {/* Figma 5.1 Explore, Popover/Explore/Columns (63:3978): find, the columns to tick and
            drag, Density, Reset columns. */}
        <div className="exm-cols">
          <label className="exm-cols__find">
            <Icon name="explore" />
            <input type="search" aria-label="Find a column" placeholder="Find a column…" value={search} autoComplete="off" onChange={(e) => setSearch(e.target.value)} />
          </label>
          <p className="exm-cols__head" id={`${id}-cols`}>
            Columns, drag to reorder
          </p>
          <ul className="exm-cols__list" aria-labelledby={`${id}-cols`} aria-describedby={`${id}-keys`}>
            {list.map((c) => {
              const def = columnDef(c);
              const fixed = FIXED.has(c);
              const on = fixed || isShown(prefs, auto, c);
              return (
                <li
                  key={c}
                  className={`exm-cols__item${dragging === c ? " is-dragging" : ""}${fixed ? " is-fixed" : ""}`}
                  draggable={!search}
                  onDragStart={(e) => {
                    setDragging(c);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", c);
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => onDrop(e, c)}
                  onDragEnd={() => setDragging(null)}
                  onKeyDown={(e) => onKey(e, c)}
                  data-column={c}
                >
                  <span className="exm-cols__grip" aria-hidden="true">
                    ⋮⋮
                  </span>
                  <label className="exm-cols__label">
                    <span className="exm-cols__check">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={fixed}
                        onChange={(e) => onPrefs({ ...prefs, shown: { ...prefs.shown, [c]: e.target.checked } })}
                      />
                      <Icon name="check" />
                    </span>
                    <span className="exm-cols__name">{def.label}</span>
                  </label>
                  {fixed ? (
                    <span className="exm-cols__note">always on</span>
                  ) : prefs.shown[c] === undefined && auto.has(c) ? (
                    <span className="exm-cols__note">empty, hidden</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="ex-sr" id={`${id}-keys`}>
            Alt with the up and down arrow keys moves the focused column.
          </p>
          <hr />
          <p className="exm-cols__head" id={`${id}-density`}>
            Density
          </p>
          <div className="exm-density" role="radiogroup" aria-labelledby={`${id}-density`}>
            {(["compact", "comfortable"] as const).map((d) => (
              <button key={d} type="button" role="radio" aria-checked={prefs.density === d} className="exm-density__opt" onClick={() => onPrefs({ ...prefs, density: d })}>
                {d === "compact" ? "Compact" : "Comfortable"}
              </button>
            ))}
          </div>
          <hr />
          <button type="button" className="exm-cols__reset" aria-keyshortcuts="Meta+U" onClick={() => onPrefs(DEFAULT_PREFS)}>
            Reset columns
            <kbd>⌘U</kbd>
          </button>
        </div>
      </PopMenu>
    </>
  );
}
