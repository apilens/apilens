"use client";

import { type ReactNode, useState } from "react";

/**
 * A long message clamped to about 12 lines with a "Show all" toggle (P8.6), so one pasted
 * document does not push the rest of the transcript out of view. The reply is never clamped.
 */
export function Clamped({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className={`ai-tx__clamp${open ? " is-open" : ""}`}>{children}</div>
      <button type="button" className="ai-tx__more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Show less" : "Show all"}
      </button>
    </>
  );
}
