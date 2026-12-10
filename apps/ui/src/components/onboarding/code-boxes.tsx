"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { CODE_LENGTH, completesCode, normaliseCode } from "@/lib/code-input";
import { useCodeKeys } from "./code-keys";

/** How long a wrong code shakes (red, digits still shown) before the boxes clear: `obShake` in app.css. */
const SHAKE_MS = 360;

export interface CodeBoxesProps {
  /** The digits so far (at most six). */
  value: string;
  /** Every change: typed, pasted, autofilled, typed elsewhere on the page, or cleared after a wrong code. */
  onChange: (next: string) => void;
  /** The sixth digit arrived: the code submits itself. Enter on a full code calls it too. */
  onComplete: (code: string) => void;
  /** Bump it once per wrong answer: the boxes shake red, then clear and take focus again. */
  wrong?: number;
  /** Red boxes while an error about this code is on screen. */
  invalid?: boolean;
  /** Too many wrong codes: dimmed, nothing can be typed until a new code is asked for. */
  locked?: boolean;
  /** A check is in flight: input is ignored (the field keeps focus). */
  busy?: boolean;
  /** Digits typed and codes pasted anywhere on the page land here (off while another field is shown). */
  typeAnywhere?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
  describedBy?: string;
  label?: string;
}

/**
 * Six boxes over one real input, so typing, paste, autofill and one-time-code all work. States:
 * empty, typing (the next box shows a cursor), filled, error (red; a wrong answer shakes, then
 * clears and refocuses) and locked. A paste keeps only its digits, and the sixth digit submits.
 * The input has no maxLength: the browser would cut "482 913" to "482 91" before it is cleaned.
 */
export function CodeBoxes({
  value,
  onChange,
  onComplete,
  wrong = 0,
  invalid = false,
  locked = false,
  busy = false,
  typeAnywhere = true,
  inputRef,
  describedBy,
  label = "6-digit code",
}: CodeBoxesProps) {
  const own = useRef<HTMLInputElement>(null);
  const input = inputRef ?? own;
  const [shaking, setShaking] = useState(false);
  const latest = useRef(onChange);
  latest.current = onChange;

  // A new wrong answer: shake with the digits still showing, then clear and refocus.
  const seen = useRef(wrong);
  useEffect(() => {
    if (wrong === seen.current) return;
    seen.current = wrong;
    if (!wrong) return;
    setShaking(true);
    const t = setTimeout(() => {
      setShaking(false);
      latest.current("");
      input.current?.focus();
    }, SHAKE_MS);
    return () => clearTimeout(t);
  }, [wrong, input]);

  /** The field's new value, from the input, a key typed elsewhere, or a paste. */
  const enter = (text: string) => {
    if (locked || busy || shaking) return;
    const next = normaliseCode(text);
    onChange(next);
    if (completesCode(value, next)) onComplete(next);
  };
  useCodeKeys(input, value, enter, typeAnywhere && !locked);

  const cls = ["ob-code6", shaking && "is-shake", (shaking || invalid) && "is-error", locked && "is-locked"].filter(Boolean).join(" ");
  return (
    <div className={cls} onClick={() => input.current?.focus()}>
      {Array.from({ length: CODE_LENGTH }, (_, i) => (
        <span key={i} className={i === value.length && !locked && !shaking ? "cur" : undefined} aria-hidden="true">
          {value[i] ?? ""}
        </span>
      ))}
      <input
        ref={input}
        value={value}
        onChange={(e) => enter(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && value.length === CODE_LENGTH && !busy && !locked) onComplete(value);
        }}
        name="code"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        disabled={locked}
        aria-label={label}
        aria-invalid={shaking || invalid || undefined}
        aria-describedby={describedBy}
      />
    </div>
  );
}
