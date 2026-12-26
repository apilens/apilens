"use client";

import { useState } from "react";

/**
 * The header row of the declared routes in the endpoints table (DeclaredRoutes): the chevron, the
 * title, the count and why they are listed; it shows or hides their rows (the tbody `target`).
 */
export function DeclaredToggle({ target, count, lead }: { target: string; count: number; lead: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      className="tr-declared__btn"
      aria-expanded={open}
      aria-controls={target}
      onClick={() => {
        const next = !open;
        setOpen(next);
        document.getElementById(target)?.toggleAttribute("hidden", !next);
      }}
    >
      <svg className="tr-declared__chev" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m6 4 4 4-4 4" />
      </svg>
      <span className="tr-declared__title">Declared routes without traffic</span>
      <span className="ah-badge tr-declared__n">{count.toLocaleString("en-US")}</span>
      <span className="tr-declared__lead">{lead}</span>
    </button>
  );
}
