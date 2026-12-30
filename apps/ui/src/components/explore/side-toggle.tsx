"use client";

import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { Tip } from "./tip";

/** At and under this width the shell's menu is a drawer (Explore's DRAWER_AT). */
const NARROW = "(max-width: 860px)";

/**
 * The filter row's sidebar toggle: folds the shell's menu (the filters) away on wide screens,
 * remembered in this browser under `storageKey`; where the menu is a drawer, it opens the drawer.
 */
export function SideToggle({ storageKey }: { storageKey: string }) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    try {
      setHidden(window.localStorage.getItem(storageKey) === "1");
    } catch {}
  }, [storageKey]);
  useEffect(() => {
    const menu = document.querySelector<HTMLElement>(".shell-menu");
    if (!menu) return;
    if (hidden) menu.setAttribute("data-ex-hidden", "");
    else menu.removeAttribute("data-ex-hidden");
    return () => menu.removeAttribute("data-ex-hidden");
  }, [hidden]);
  const toggle = () => {
    if (window.matchMedia(NARROW).matches) {
      document.querySelector<HTMLButtonElement>(".tb-menu")?.click();
      return;
    }
    const next = !hidden;
    setHidden(next);
    try {
      window.localStorage.setItem(storageKey, next ? "1" : "0");
    } catch {}
  };
  const label = hidden ? "Show filters" : "Hide filters";
  return (
    <div className="exr-side">
      <Tip label={label}>
        <button type="button" className="exr-sidebtn" aria-label={label} aria-expanded={!hidden} onClick={toggle}>
          <Icon name={hidden ? "panelOpen" : "panelClose"} />
        </button>
      </Tip>
    </div>
  );
}
