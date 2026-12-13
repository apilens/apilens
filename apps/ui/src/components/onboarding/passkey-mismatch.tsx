"use client";

import { mismatchCopy } from "@/lib/passkey-sign-in";
import { BusyButton } from "./auth-primitives";
import { ObShell } from "./ob";

/**
 * K6 (Figma 176:11050): the passkey picked belongs to another account than the one typed. Never
 * switch accounts silently: "Continue as" that account, or the code for the typed address.
 * "Change" on the account goes back to where the person was.
 */
export function PasskeyMismatch({
  typed,
  account,
  busy,
  onConfirm,
  onCode,
  onBack,
}: {
  typed: string;
  account: string;
  /** "confirm" while Continue as … signs in, "code" while the code goes out. */
  busy: "confirm" | "code" | null;
  onConfirm: () => unknown;
  onCode: () => unknown;
  onBack: () => void;
}) {
  const copy = mismatchCopy(typed, account);
  return (
    <ObShell
      busy={busy !== null}
      title={copy.title}
      lead={copy.lead}
      account={{ email: account, onChange: onBack }}
      actions={
        <>
          <BusyButton busy={busy === "confirm"} disabled={busy !== null} onClick={onConfirm}>
            {copy.confirm}
          </BusyButton>
          <button type="button" className="ah-btn ah-btn--secondary au-btn-full sx-provider" onClick={onCode} disabled={busy !== null}>
            {copy.code}
          </button>
        </>
      }
    />
  );
}
