"use client";

import { type ReactNode, type Ref, useEffect, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { Icon, type IconName } from "./icons";
import "./copy-action.css";

/** How long a copy button says "Copied" (or that the browser refused). */
const SAID_MS = 1600;

/**
 * The product's copy button: an icon and a word, that answers in place: its label turns into a check and "Copied" for a moment
 * (or "Couldn’t copy" when the browser blocks the clipboard), with no line of text pushed into
 * the layout. The write starts inside the click, as Safari asks (lib/clipboard). A screen reader
 * hears the result through the button's own live text.
 */
export function CopyAction({
  text,
  label = "Copy",
  ariaLabel,
  icon = "copy",
  className = "ah-btn ah-btn--ghost ah-btn--sm",
  disabled,
  iconOnly = false,
  textOnly = false,
  onResult,
  ref,
}: {
  /** What to copy, read at click time. */
  text: () => string;
  label?: ReactNode;
  ariaLabel: string;
  icon?: IconName;
  className?: string;
  disabled?: boolean;
  /** Only the icon shows (a tooltip carries the name); the result still swaps it for a check. */
  iconOnly?: boolean;
  /** Only the word shows (Figma's settings rows: a plain "Copy"); the result still swaps the word. */
  textOnly?: boolean;
  /** Told whether it worked, for a page that adds its own words or selects the text. */
  onResult?: (ok: boolean) => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!said) return;
    const t = window.setTimeout(() => setSaid(null), SAID_MS);
    return () => window.clearTimeout(t);
  }, [said]);

  return (
    <button
      ref={ref}
      type="button"
      className={`${className} ex-copy${said ? ` is-${said}` : ""}${iconOnly ? " ex-tbtn--icon" : ""}`}
      aria-label={said === "copied" ? `${ariaLabel}: copied` : said === "failed" ? `${ariaLabel}: couldn’t copy` : ariaLabel}
      disabled={disabled}
      onClick={() =>
        copyText(text()).then((ok) => {
          setSaid(ok ? "copied" : "failed");
          onResult?.(ok);
        })
      }
    >
      {textOnly ? null : said === "copied" ? <Icon name="check" /> : <Icon name={icon} />}
      {iconOnly ? null : <span>{said === "copied" ? "Copied" : said === "failed" ? "Couldn’t copy" : label}</span>}
    </button>
  );
}
