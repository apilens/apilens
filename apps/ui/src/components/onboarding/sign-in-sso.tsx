"use client";

import Link from "next/link";
import { type FormEvent, useState } from "react";
import { SSO_LOOKUP_FAILED, SSO_NEEDS_EMAIL, SSO_NOT_SET_UP, lookupSSO } from "@/lib/sso";
import { ObShell } from "./ob";

/**
 * Supabase's /sign-in-sso: one work email, then the organization's identity provider. The lookup
 * (`lookupSSO`) answers where that domain signs in; a domain without SSO says so and points back
 * to the other ways in. Identity still enforces SSO on the email code, so nothing here admits anyone.
 */
export function SignInSSO({ next }: { next?: string }) {
  const [email, setEmail] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const keepNext = next ? `?${new URLSearchParams({ next })}` : "";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const address = email.trim();
    if (!address) return setProblem(SSO_NEEDS_EMAIL);
    setBusy(true);
    setProblem(null);
    const res = await lookupSSO({ email: address, next });
    if (res.kind === "match") {
      window.location.assign(res.match.startUrl);
      return; // keep the loading state until the provider's page replaces this one
    }
    setBusy(false);
    setProblem(res.kind === "none" ? SSO_NOT_SET_UP : SSO_LOOKUP_FAILED);
  };

  return (
    <ObShell
      busy={busy}
      title="Sign in with SSO"
      lead="For organizations that sign in through their company’s identity provider."
      actions={
        <>
          <button type="submit" form="sso-form" className={`ah-btn ah-btn--primary ah-btn--lg${busy ? " is-loading" : ""}`} disabled={busy} aria-busy={busy || undefined}>
            Continue
          </button>
          <Link className="ah-btn ah-btn--ghost" href={`/sign-in${keepNext}`}>
            Use another way to sign in
          </Link>
        </>
      }
    >
      <form id="sso-form" onSubmit={submit} noValidate>
        <div className="ob-f">
          <label className="ob-l" htmlFor="sso-email">
            Work email
          </label>
          <div className={`ob-in${problem ? " bad" : ""}`}>
            <input
              id="sso-email"
              type="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              placeholder="you@company.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setProblem(null);
              }}
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? "sso-err" : undefined}
            />
          </div>
          {problem ? (
            <p id="sso-err" className="ob-err" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
      </form>
    </ObShell>
  );
}
