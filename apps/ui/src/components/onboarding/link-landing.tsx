"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, type MouseEvent, type ReactNode, useEffect, useState } from "react";
import { NETWORK_MESSAGE, errorMessage, rateLimitMessage, startEmail } from "@/lib/email-start";
import { openingLead, switchingLead } from "@/lib/link-copy";
import { emailInitials } from "@/lib/remembered-account";
import { ObIcon, ObShell, describedBy } from "./ob";

const valid = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());

/** The magic-link screens: the shell, off the step track. */
function LinkShell({ title, lead, children, below, busy }: { title: string; lead: ReactNode; children: ReactNode; below?: ReactNode; busy?: boolean }) {
  return (
    <ObShell title={title} lead={lead} below={below} busy={busy}>
      {children}
    </ObShell>
  );
}

/**
 * The primary button while a link is exchanged: an anchor to the exchange (so it still works
 * without JS), shown busy. A plain anchor, not a Link: a prefetch would spend the link.
 */
function BusyLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="ah-btn ah-btn--primary ah-btn--lg is-busy" href={href} rel="noreferrer" aria-busy="true">
      <span className="sx-spin" aria-hidden="true" />
      {children}
    </a>
  );
}

/**
 * "Signing you in" (V13): the link is exchanged from the browser rather than by a server redirect,
 * so a mail scanner that only fetches `/verify?token=` spends nothing.
 */
export function LinkOpening({ email, location }: { email?: string; location: string }) {
  useEffect(() => {
    window.location.replace(location);
  }, [location]);
  return (
    <ObShell busy title="Signing you in" lead={openingLead(email)} account={email ? { email } : undefined} actions={<BusyLink href={location}>Signing in</BusyLink>} />
  );
}

/** `/verify` with `next` (and `email`) kept, for "enter the code instead". */
function codePath(email: string | undefined, next: string | undefined): string {
  const q = new URLSearchParams({ flow: "signin" });
  if (email) q.set("email", email);
  if (next) q.set("next", next);
  return `/verify?${q}`;
}

/**
 * A magic link that could not sign in (#316). `expired`: identity answered `invalid_token` or
 * `code_expired` (unknown, used, superseded or past its lifetime). `error`: identity could not be
 * reached. Both offer a new link, with the address from the link prefilled.
 */
export function LinkProblem({ problem, email: initial, next }: { problem: "expired" | "error"; email?: string; next?: string }) {
  const router = useRouter();
  const [email, setEmail] = useState(initial ?? "");
  const [touched, setTouched] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bad = touched && !valid(email);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (sending) return;
    if (!valid(email)) return setTouched(true);
    setSending(true);
    setError(null);
    const res = await startEmail({ email: email.trim(), intent: "signin", next });
    if (res.kind === "sent") return router.push(res.next);
    setSending(false);
    switch (res.kind) {
      case "rate_limited":
      case "cooldown":
        setError(rateLimitMessage(res.retryAfter));
        break;
      case "network":
        setError(NETWORK_MESSAGE);
        break;
      default:
        setError(errorMessage(res.code));
    }
  };

  const expired = problem === "expired";
  return (
    <LinkShell
      busy={sending}
      title={expired ? "Link expired" : "We couldn’t sign you in"}
      lead={
        expired
          ? "This link has expired or was already used. Send a new link to sign in."
          : "Something went wrong opening this link. Send a new link, or enter the code from the email."
      }
      below={
        <>
          Back to <Link className="cp-link" href={next ? `/sign-in?${new URLSearchParams({ next })}` : "/sign-in"}>sign in</Link>
        </>
      }
    >
      <form className="ob-f" onSubmit={send} noValidate data-link-problem={problem}>
        <label className="ob-l" htmlFor="ml-email">
          Work email
        </label>
        <div className={`ob-in${bad ? " bad" : ""}`}>
          <input
            id="ml-email"
            name="email"
            type="email"
            autoComplete="email"
            autoFocus={!initial}
            placeholder="you@company.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onBlur={() => setTouched(true)}
            aria-invalid={bad}
            aria-describedby={describedBy(bad && "ml-err", error && "ml-problem")}
          />
        </div>
        {bad ? (
          <p id="ml-err" className="ob-err">
            Enter a work email like you@company.com.
          </p>
        ) : null}
        {error ? (
          <p id="ml-problem" className="ob-err" role="alert">
            {error}
          </p>
        ) : null}
        <div style={{ marginTop: 14 }}>
          <button type="submit" className={`ah-btn ah-btn--primary au-btn-full${sending ? " is-loading" : ""}`} disabled={sending} aria-busy={sending || undefined}>
            <ObIcon name="redo" />
            Send a new link
          </button>
        </div>
      </form>
      {!expired && valid(email) ? (
        // V15: the code from the same email still works when the link could not be checked.
        <div style={{ marginTop: 10 }}>
          <Link className="ah-btn ah-btn--secondary au-btn-full" href={codePath(email.trim(), next)}>
            <ObIcon name="mail" />
            Enter the code instead
          </Link>
        </div>
      ) : null}
    </LinkShell>
  );
}

/**
 * A magic link opened while signed in as someone else (#316). "Continue" keeps the current session
 * and leaves the link unused; "Switch" exchanges it, replacing the session.
 */
export function SignedInAs({ current, linkEmail, continueTo, switchTo }: { current: string; linkEmail?: string; continueTo: string; switchTo: string }) {
  // "Switching account" (V16) while the exchange replaces the session.
  const [switching, setSwitching] = useState(false);
  const doSwitch = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    setSwitching(true);
    window.location.assign(switchTo);
  };
  if (switching) {
    return (
      <ObShell
        busy
        title="Switching account"
        lead={switchingLead(current, linkEmail)}
        account={linkEmail ? { email: linkEmail } : undefined}
        actions={<BusyLink href={switchTo}>Switching</BusyLink>}
      />
    );
  }
  return (
    <LinkShell
      title="You’re already signed in"
      lead={
        linkEmail ? (
          <>
            You are signed in as <b>{current}</b>. This link signs in <b>{linkEmail}</b>.
          </>
        ) : (
          <>
            You are signed in as <b>{current}</b>. This link may sign in a different account.
          </>
        )
      }
    >
      <div className="ob-f">
        <div className="ob-row">
          <span className="cp-av cp-av--sm">{emailInitials(current)}</span>
          <span className="t">
            <b>{current}</b>
            <small>Signed in on this device</small>
          </span>
        </div>
      </div>
      <div style={{ display: "grid", gap: 10, marginTop: 14 }}>
        <Link className="ah-btn ah-btn--primary au-btn-full" href={continueTo}>
          Continue as {current}
          <ObIcon name="next" />
        </Link>
        {/* A plain anchor: the exchange is a Route Handler navigation, and a prefetch would spend the link. */}
        <a className="ah-btn ah-btn--secondary au-btn-full" href={switchTo} rel="noreferrer" onClick={doSwitch}>
          <ObIcon name="user" />
          {linkEmail ? `Switch to ${linkEmail}` : "Switch account"}
        </a>
      </div>
    </LinkShell>
  );
}
