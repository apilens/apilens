"use client";

import { useEffect, useState } from "react";
import { addPasskey } from "@/lib/auth/passkey-register";
import type { User } from "@/lib/identity";
import { leaveFlow } from "@/lib/leave-flow";
import { markOfferShown } from "@/lib/passkey-offer";
import { rememberPasskeySignIn } from "@/lib/remembered-account";
import { BusyButton, QuietAction } from "./auth-primitives";
import { ObIcon, ObShell } from "./ob";

type Step = "offer" | "saved" | "skipped";

/**
 * After an email-code sign-in (Figma K10 `176:11337`): save a passkey on this device and skip the
 * code next time. "Add a passkey" runs the browser's create sheet (K11) with the Security
 * settings ceremony; saved on this device (K12) it remembers the account as a passkey one, so
 * Continue opens it next time. Cancelled, already there or refused (K13) is never a blocker: carry on.
 */
export function PasskeyOffer({ user, next, continueLabel }: { user: Pick<User, "name" | "email">; next: string; continueLabel: string }) {
  const [step, setStep] = useState<Step>("offer");
  const [busy, setBusy] = useState(false);
  // Shown counts as offered: it stays away for 30 days whatever the person does next.
  useEffect(() => markOfferShown(user.email), [user.email]);

  const add = async () => {
    setBusy(true);
    const res = await addPasskey({});
    setBusy(false);
    if (res.ok) {
      // Saved on a phone or a security key: Continue keeps emailing a code on this device.
      if (res.onDevice) rememberPasskeySignIn(user.email, true);
      setStep("saved");
      return;
    }
    setStep("skipped");
  };

  const go = () => {
    setBusy(true);
    leaveFlow(next);
  };
  const onward = (
    <BusyButton busy={busy} onClick={go}>
      <ObIcon name="next" />
      {continueLabel}
    </BusyButton>
  );

  if (step === "saved") {
    return (
      <ObShell
        user={user}
        busy={busy}
        title="Passkey saved"
        lead={`Next time, choose ${user.email} in the email field or press “Sign in with a passkey”. No code needed.`}
        actions={onward}
      />
    );
  }
  if (step === "skipped") {
    return (
      <ObShell user={user} busy={busy} title="No passkey saved" lead="That’s fine. You can add one any time in Settings › Security." actions={onward} />
    );
  }
  return (
    <ObShell
      user={user}
      busy={busy}
      title="Sign in faster next time"
      lead="Save a passkey on this device and skip the email code. It uses your fingerprint, face or screen lock."
      actions={
        <>
          <BusyButton busy={busy} onClick={add}>
            <ObIcon name="key" />
            Add a passkey
          </BusyButton>
          <QuietAction onClick={go} disabled={busy}>
            Not now
          </QuietAction>
        </>
      }
    />
  );
}
