"use client";

import { useEffect } from "react";

/**
 * Reloads an auth page the browser restores from its back-forward cache (Back after signing in),
 * so the server's auth gate decides again instead of showing a finished step from memory.
 */
export function FreshOnRestore() {
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  return null;
}
