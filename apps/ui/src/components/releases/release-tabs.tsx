"use client";

import Link from "next/link";
import { type KeyboardEvent, useRef } from "react";
import { RELEASE_TABPANEL_ID, type ReleaseTab, releaseTabId } from "@/lib/releases";
import "../apps/apps.css";

/**
 * A release's tabs (Figma RL2–RL6): Overview, Endpoints, Issues, Commits, Deploys, each with its
 * count, kept in the URL (`?tab=`) as the app page's tabs are. Arrow keys, Home and End move
 * between them; Enter or Space opens one.
 */
export function ReleaseTabs({ tabs, current }: { tabs: { id: ReleaseTab; label: string; count?: number | null; href: string }[]; current: ReleaseTab }) {
  const refs = useRef<(HTMLAnchorElement | null)[]>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = refs.current.findIndex((el) => el === document.activeElement);
    if (at < 0) return;
    const n = tabs.length;
    let to: number | null = null;
    if (e.key === "ArrowRight") to = (at + 1) % n;
    else if (e.key === "ArrowLeft") to = (at - 1 + n) % n;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = n - 1;
    else if (e.key === " ") {
      e.preventDefault();
      refs.current[at]?.click();
      return;
    }
    if (to === null) return;
    e.preventDefault();
    refs.current[to]?.focus();
  };
  return (
    <div className="ap-tabs rel-tabs" role="tablist" aria-label="Release views" onKeyDown={onKeyDown}>
      {tabs.map((t, i) => (
        <Link
          key={t.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          id={releaseTabId(t.id)}
          role="tab"
          href={t.href}
          scroll={false}
          aria-selected={t.id === current}
          aria-controls={RELEASE_TABPANEL_ID}
          tabIndex={t.id === current ? 0 : -1}
        >
          {t.label}
          {t.count === null || t.count === undefined ? null : <span className="rel-tabs__n">{t.count}</span>}
        </Link>
      ))}
    </div>
  );
}
