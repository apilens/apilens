"use client";

import { useRouter } from "next/navigation";
import type { MouseEvent, ReactNode } from "react";

/**
 * A table row that opens `href` when clicked anywhere (whole rows are clickable). Its first cell
 * holds a real link to the same place, so the keyboard, middle-click and screen readers use that;
 * a click that lands on a link or a selection of text does nothing extra.
 */
export function RowLink({ href, current = false, children }: { href: string; current?: boolean; children: ReactNode }) {
  const router = useRouter();
  const onClick = (e: MouseEvent<HTMLTableRowElement>) => {
    if ((e.target as Element).closest("a, button")) return;
    if (window.getSelection()?.toString()) return;
    if (e.metaKey || e.ctrlKey) window.open(href, "_blank", "noopener");
    else router.push(href);
  };
  return (
    <tr className={`rel-link${current ? " is-current" : ""}`} onClick={onClick}>
      {children}
    </tr>
  );
}
