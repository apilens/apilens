"use client";

import Link from "next/link";
import { Fragment, type ReactNode, useEffect, useRef } from "react";
import { Icon, type IconName } from "../icons";

export interface MenuGroup {
  label?: string;
  options: { key: string; text: string; href: string; current: boolean }[];
}

/**
 * A toolbar menu of the Releases band (Figma "Toolbar button", 26px): an icon and the current
 * choice; it opens its options as links, so the choice stays in the URL. Closes on a pick, on Esc
 * and on a click outside it.
 */
export function ToolbarMenu({ icon, text, label, groups }: { icon: IconName; text: string; label: string; groups: MenuGroup[] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      const el = ref.current;
      if (!el?.open) return;
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !el.contains(e.target as Node)) el.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);
  return (
    <details className="rel-menu" ref={ref}>
      <summary aria-label={`${label}: ${text}`}>
        <Icon name={icon} />
        {text}
      </summary>
      <nav className="rel-menu__list" aria-label={label}>
        {groups.map((g, i) => (
          <div key={g.label ?? i} role="group" aria-label={g.label}>
            {g.label ? <p className="rel-menu__group">{g.label}</p> : null}
            {g.options.map((o) => (
              <Link
                key={o.key}
                href={o.href}
                aria-current={o.current ? "true" : undefined}
                onClick={() => {
                  if (ref.current) ref.current.open = false;
                }}
              >
                {o.text}
              </Link>
            ))}
          </div>
        ))}
      </nav>
    </details>
  );
}

/** The 48px band over a Releases page (Figma RUM/Page header): crumbs, then the toolbar at the right. */
export function ReleasesBar({ crumbs, children }: { crumbs: { text: string; href?: string }[]; children?: ReactNode }) {
  const last = crumbs[crumbs.length - 1];
  return (
    <div className="rel-bar">
      <nav className="rel-bar__crumbs" aria-label="Breadcrumb">
        {crumbs.slice(0, -1).map((c) => (
          <Fragment key={c.text}>
            <Link href={c.href ?? "#"}>{c.text}</Link>
            <span className="rel-sep" aria-hidden="true">
              /
            </span>
          </Fragment>
        ))}
        <h1 className="rel-bar__title">{last.text}</h1>
      </nav>
      {children ? <div className="rel-bar__end">{children}</div> : null}
    </div>
  );
}

/** Stage or health as a glyph and a word; red only for Faulty. */
export function StateWord({ kind, text }: { kind: string; text: string }) {
  return <span className={`rel-state rel-state--${kind}`}>{text}</span>;
}

/** Adoption as a 64px track and its share. */
export function Adoption({ share }: { share: number }) {
  const v = Math.max(0, Math.min(1, share || 0));
  return (
    <span className="rel-adopt">
      <span className="rel-adopt__track" aria-hidden="true">
        <span className="rel-adopt__fill" style={{ width: `${v * 100}%` }} />
      </span>
      <span className="rel-adopt__pct">{Math.round(v * 100)}%</span>
    </span>
  );
}
