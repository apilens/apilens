"use client";

import { type ReactNode, useEffect, useRef } from "react";
import "./explore-drawer.css";

/** What a click may land on and keep the drawer open: portalled popovers, menus and dialogs. */
const KEEP_OPEN = ".org-pop, .exc-menu, .ah-dialog, [role='dialog']";

/**
 * The drawer a list opens one item in (#1061), Explore's request drawer and the Traces list's
 * trace drawer: Supabase's Sheet from the right (packages/ui shadcn/ui/sheet.tsx: `fixed inset-y-0
 * right-0 h-full border-l bg-popover shadow-lg`, slide in 300ms, sheet.tsx:200-214) without its
 * overlay (`hasOverlay={false}`, sheet.tsx:164), so the list behind it stays readable and never
 * reflows. The whole screen on phones. A click outside it closes it, except on a row of the list
 * (`rows`, a selector), which opens that row instead; Esc is the page's to handle.
 */
export function DrawerSheet({ label, rows, className, onClose, children }: { label: string; rows: string; className?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const keep = `${rows}, ${KEEP_OPEN}`;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t || ref.current?.contains(t)) return;
      // Rows switch the item; popovers and menus (portalled) keep it open.
      if (t.closest?.(keep)) return;
      close.current();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [rows]);
  return (
    <div ref={ref} className={`ah-drawer exd-sheet${className ? ` ${className}` : ""}`} role="dialog" aria-modal="false" aria-label={label}>
      {children}
    </div>
  );
}
