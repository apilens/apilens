"use client";

import type { Ref } from "react";
import type { SignUpNames } from "@/lib/sign-up-names";
import { describedBy } from "./ob";

/** First and last name side by side, for creating an account (sign up and an invitation). */
export function NameFields({
  id,
  names,
  onChange,
  errors,
  firstRef,
}: {
  /** Prefix of the field ids. */
  id: string;
  names: SignUpNames;
  onChange: (names: SignUpNames) => void;
  errors: { first: string | null; last: string | null };
  firstRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div className="sx-row2">
      <div className="ob-f">
        <label className="ob-l" htmlFor={`${id}-first`}>
          First name
        </label>
        <div className={`ob-in${errors.first ? " bad" : ""}`}>
          <input ref={firstRef} id={`${id}-first`} name="given-name" autoComplete="given-name" autoFocus value={names.first} onChange={(e) => onChange({ ...names, first: e.target.value })} aria-invalid={Boolean(errors.first)} aria-describedby={describedBy(errors.first && `${id}-first-err`)} />
        </div>
        {errors.first ? (
          <p id={`${id}-first-err`} className="ob-err">
            {errors.first}
          </p>
        ) : null}
      </div>
      <div className="ob-f">
        <label className="ob-l" htmlFor={`${id}-last`}>
          Last name
        </label>
        <div className={`ob-in${errors.last ? " bad" : ""}`}>
          <input id={`${id}-last`} name="family-name" autoComplete="family-name" value={names.last} onChange={(e) => onChange({ ...names, last: e.target.value })} aria-invalid={Boolean(errors.last)} aria-describedby={describedBy(errors.last && `${id}-last-err`)} />
        </div>
        {errors.last ? (
          <p id={`${id}-last-err`} className="ob-err">
            {errors.last}
          </p>
        ) : null}
      </div>
    </div>
  );
}
