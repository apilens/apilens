"use client";

import { type RefObject, useEffect, useRef } from "react";

/**
 * Lets a 6-digit code field take digits typed (or a code pasted) anywhere on the page, not only
 * while its hidden input has focus: a click elsewhere blurs that input, and typing then went
 * nowhere. A digit or Backspace typed outside any other field, or a paste there, refocuses the
 * input and goes to `onText` as the field's new value (built from `value`).
 */
export function useCodeKeys(input: RefObject<HTMLInputElement | null>, value: string, onText: (next: string) => void, enabled = true) {
  // The handlers below are registered once; they read the latest value and callback from here.
  const latest = useRef({ value, onText, enabled });
  latest.current = { value, onText, enabled };

  useEffect(() => {
    const elsewhere = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      if (!el || el === input.current) return false;
      return !(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
    };
    const onKey = (e: KeyboardEvent) => {
      const { value: v, onText: fn, enabled: on } = latest.current;
      if (!on || e.metaKey || e.ctrlKey || e.altKey || !elsewhere(e.target)) return;
      if (/^\d$/.test(e.key)) {
        e.preventDefault();
        input.current?.focus();
        fn(v + e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        input.current?.focus();
        fn(v.slice(0, -1));
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const { onText: fn, enabled: on } = latest.current;
      if (!on || !elsewhere(e.target)) return;
      const text = e.clipboardData?.getData("text") ?? "";
      if (!/\d/.test(text)) return;
      e.preventDefault();
      input.current?.focus();
      fn(text);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("paste", onPaste);
    };
  }, [input]);
}
