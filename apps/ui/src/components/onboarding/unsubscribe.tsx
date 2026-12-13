"use client";

import { useState, useTransition } from "react";
import { setSubscription } from "@/app/(auth)/unsubscribe/[token]/actions";
import type { EmailSubscription } from "@/lib/identity";
import { BusyButton, QuietAction } from "./auth-primitives";
import { ObIcon, ObShell } from "./ob";

/**
 * The alert email unsubscribe page: names the address, channel and project, and stops the emails
 * with one button. Once unsubscribed it offers to subscribe again, in case of a misclick.
 */
export function UnsubscribePage({ token, initial }: { token: string; initial: EmailSubscription }) {
  const [sub, setSub] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const set = (unsubscribed: boolean) => {
    if (pending) return;
    setError(null);
    start(async () => {
      const res = await setSubscription(token, unsubscribed);
      if (res.ok) setSub(res.subscription);
      else setError(res.error);
    });
  };

  const where = (
    <>
      the <b>{sub.channel}</b> channel of <b>{sub.project}</b>
    </>
  );
  const err = error ? (
    <p className="ob-err" role="alert">
      {error}
    </p>
  ) : null;

  if (sub.unsubscribed) {
    return (
      <ObShell
        busy={pending}
        title="You're unsubscribed"
        lead={
          <>
            <b>{sub.address_masked}</b> no longer gets alert and incident emails from {where}. A project admin can still see the
            address on the channel.
          </>
        }
        actions={
          <QuietAction lead="Unsubscribed by mistake?" onClick={() => set(false)} busy={pending}>
            Subscribe again
          </QuietAction>
        }
      >
        {err}
      </ObShell>
    );
  }
  return (
    <ObShell
      busy={pending}
      title="Stop these alert emails?"
      lead={
        <>
          <b>{sub.address_masked}</b> gets alert and incident emails from {where}. Other channels and other emails are not affected.
        </>
      }
      actions={
        <BusyButton busy={pending} onClick={() => set(true)}>
          <ObIcon name="mail" />
          Stop these emails
        </BusyButton>
      }
    >
      {err}
    </ObShell>
  );
}

/** A link that doesn't work (or can't be checked right now). */
export function UnsubscribeProblem({ message }: { message: string }) {
  return <ObShell title="Can't open this link" lead={message} />;
}
