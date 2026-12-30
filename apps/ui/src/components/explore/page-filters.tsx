"use client";

import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Icon } from "../icons";

/**
 * The fixed filters of a page (Figma 3.31 Filter bar, Page filters): App, Environment and Time
 * range, joined, always shown and never repeated as pills. What people add goes in the filter box
 * beside them (`.exp`).
 */
export function PageFilters({ children }: { children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring a legend and borders of its own.
    <div className="exr-scopes" role="group" aria-label="Page filters">
      {children}
    </div>
  );
}

/** One fixed filter's button: its icon, what is picked and a chevron. `picked` marks a narrowed page. */
export function PageFilterButton({
  icon,
  name,
  text,
  picked = false,
  open,
  ...rest
}: { icon: "box" | "layers" | "clock"; name: string; text: string; picked?: boolean; open: boolean; ref?: Ref<HTMLButtonElement> } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "name">) {
  return (
    <button type="button" className={`exr-scope${picked ? " is-set" : ""}`} aria-haspopup="dialog" aria-expanded={open} aria-label={`${name}: ${text}`} title={text} {...rest}>
      <Icon name={icon} />
      <span className="exr-scope__text">{text}</span>
      <Icon name="chevronDown" />
    </button>
  );
}
