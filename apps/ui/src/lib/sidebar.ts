"use client";

import { useSyncExternalStore } from "react";

// The sidebar is open (names) or collapsed (icons). Only the button at its foot and the `[` key
// change it (Figma 4.5). The choice is kept in this browser, and lives on <html data-sidebar="collapsed">,
// which SidebarScript sets before first paint, so a collapsed sidebar never flashes open.

const KEY = "apilens.sidebar.mode";
const PHONE = "(max-width: 860px)";

/**
 * Runs in the page's HTML before first paint. A constant: no user input reaches it. "hover" is the
 * removed "Expand on hover", which also rested as icons.
 */
export const SIDEBAR_SCRIPT = `try{var s=localStorage.getItem("${KEY}");if(s==="collapsed"||s==="hover")document.documentElement.dataset.sidebar="collapsed"}catch(e){}`;

const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  const phone = window.matchMedia(PHONE);
  listeners.add(fn);
  phone.addEventListener("change", fn);
  return () => {
    listeners.delete(fn);
    phone.removeEventListener("change", fn);
  };
}

export function toggleSidebar(): void {
  const root = document.documentElement;
  const collapse = root.dataset.sidebar !== "collapsed";
  if (collapse) root.dataset.sidebar = "collapsed";
  else delete root.dataset.sidebar;
  try {
    localStorage.setItem(KEY, collapse ? "collapsed" : "expanded");
  } catch {} // Storage can be blocked; the choice then lasts until reload.
  for (const fn of listeners) fn();
}

/** True while the sidebar shows only icons; never on a phone, where it is a drawer with names. */
export function useSidebarCollapsed(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset.sidebar === "collapsed" && !window.matchMedia(PHONE).matches,
    () => false,
  );
}
