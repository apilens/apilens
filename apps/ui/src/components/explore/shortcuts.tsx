"use client";

import type { RefObject } from "react";
import { PopMenu } from "../pop-menu";

/** What each key does, in the Figma's order (5.1 Explore, Popover/Explore/Shortcuts 64:3156). */
const KEYS: [string, string[]][] = [
  ["Move the open row", ["↑ ↓"]],
  ["Extend the selection", ["Shift ↑ ↓"]],
  ["Open the focused row", ["↵"]],
  ["Close the drawer, then clear the selection", ["Esc"]],
  ["Focus the filter bar", ["Shift F or /"]],
  ["Select the last filter, again to remove it", ["⌫"]],
  ["Move between filters", ["← →"]],
  ["Clear filters", ["F then C"]],
  ["Pause or resume Live", ["⌘ J"]],
  ["Reset columns", ["⌘ U"]],
  ["Refresh", ["Shift R"]],
  ["Export", ["Shift E"]],
  ["Show these shortcuts", ["?"]],
];

/**
 * Explore's keyboard shortcuts (#1053), opened with "?" or the title row's key cap: a titled 360px
 * popover, each action on the left and its keys as mono caps on the right, anchored at the
 * title row's end.
 */
export function Shortcuts({ open, onClose, anchor, keys = KEYS }: { open: boolean; onClose: () => void; anchor: RefObject<HTMLElement | null>; /** Another page's list (Traffic); Explore's by default. */ keys?: readonly [string, string[]][] }) {
  return (
    <PopMenu open={open} onClose={onClose} triggerRef={anchor} label="Keyboard shortcuts" role="dialog" align="end" width={360} className="exk-pop">
      <table className="exk">
        <caption className="exk__title">Keyboard shortcuts</caption>
        <tbody>
          {keys.map(([what, caps]) => (
            <tr key={what}>
              <th scope="row">{what}</th>
              <td>
                {caps.map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </PopMenu>
  );
}
