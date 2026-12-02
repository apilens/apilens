"use client";

import { type FormEvent, useEffect, useRef, useState, useTransition } from "react";
import { saveName } from "@/app/(auth)/onboarding/welcome/actions";
import { leaveFlow } from "@/lib/leave-flow";
import { clearPendingName, fullName, peekPendingName } from "@/lib/pending-name";
import { ObShell } from "./ob";

/**
 * The name step: first and last name, then on to `next`. Prefilled with the name this browser
 * kept from the create-account form, if any (the emailed link was opened in another tab).
 */
export function NameStep({ next, user }: { next: string; user: { name: string | null; email: string } }) {
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [leaving, setLeaving] = useState(false);
  const firstInput = useRef<HTMLInputElement>(null);
  const lastInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const kept = peekPendingName(user.email);
    if (!kept) return;
    setFirst(kept.first);
    setLast(kept.last);
  }, [user.email]);

  const missingFirst = touched && !first.trim();
  const missingLast = touched && !last.trim();
  const busy = pending || leaving;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!first.trim() || !last.trim()) {
      setTouched(true);
      (!first.trim() ? firstInput : lastInput).current?.focus();
      return;
    }
    setError(null);
    start(async () => {
      const saved = await saveName(fullName(first, last)).catch(() => ({ ok: false as const, error: "Something went wrong. Try again in a moment." }));
      if (!saved.ok) return setError(saved.error);
      clearPendingName();
      setLeaving(true);
      leaveFlow(next);
    });
  };

  return (
    <ObShell
      user={user}
      busy={busy}
      title="What should we call you?"
      lead="Your team sees this name on invitations, alerts and activity."
      actions={
        <button type="submit" form="nm-form" className={`ah-btn ah-btn--primary ah-btn--lg${busy ? " is-loading" : ""}`} disabled={busy} aria-busy={busy || undefined}>
          Continue
        </button>
      }
    >
      <form id="nm-form" onSubmit={submit} noValidate>
        <div className="sx-row2">
          <div className="ob-f">
            <label className="ob-l" htmlFor="nm-first">
              First name
            </label>
            <div className={`ob-in${missingFirst ? " bad" : ""}`}>
              <input ref={firstInput} id="nm-first" autoComplete="given-name" autoFocus maxLength={60} value={first} onChange={(e) => setFirst(e.target.value)} aria-invalid={missingFirst || undefined} aria-describedby={missingFirst || missingLast || error ? "nm-err" : undefined} />
            </div>
          </div>
          <div className="ob-f">
            <label className="ob-l" htmlFor="nm-last">
              Last name
            </label>
            <div className={`ob-in${missingLast ? " bad" : ""}`}>
              <input ref={lastInput} id="nm-last" autoComplete="family-name" maxLength={60} value={last} onChange={(e) => setLast(e.target.value)} aria-invalid={missingLast || undefined} aria-describedby={missingFirst || missingLast || error ? "nm-err" : undefined} />
            </div>
          </div>
          {missingFirst || missingLast || error ? (
            <p id="nm-err" className="ob-err sx-row2-err" role="alert">
              {error ?? "Enter your first and last name."}
            </p>
          ) : null}
        </div>
      </form>
    </ObShell>
  );
}
