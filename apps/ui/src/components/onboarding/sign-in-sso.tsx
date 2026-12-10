"use client";

import { type FormEvent, useState } from "react";
import { isEntryEmail } from "@/lib/entry-email";
import { lookupSSO, ssoPageProblem } from "@/lib/sso";
import { BusyButton, QuietAction } from "./auth-primitives";
import { ObShell, describedBy } from "./ob";

/**
 * Supabase's /sign-in-sso (76:242): one work email, then the organization's identity provider.
 * The lookup (`lookupSSO`) answers where that domain signs in; an empty address (B4), a domain
 * without SSO (B5) or a failed lookup (B6) says so under the field and keeps the address, and a
 * match redirects with Continue spinning (B7). Identity still enforces SSO on the email code, so
 * nothing here admits anyone.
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
    if (!isEntryEmail(address)) return setProblem(ssoPageProblem("empty"));
    setBusy(true);
    setProblem(null);
    const res = await lookupSSO({ email: address, next });
    if (res.kind === "match") {
      window.location.assign(res.match.startUrl);
      return; // keep the spinner until the provider's page replaces this one
    }
    setBusy(false);
    setProblem(ssoPageProblem(res));
  };

  return (
    <ObShell
      busy={busy}
      title="Sign in with SSO"
      lead="For organizations that sign in through their company’s identity provider."
      actions={
        <>
          <BusyButton type="submit" form="sso-form" busy={busy}>
            Continue
          </BusyButton>
          <QuietAction href={`/sign-in${keepNext}`}>Use another way to sign in</QuietAction>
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
              aria-describedby={describedBy(problem && "sso-err")}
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
