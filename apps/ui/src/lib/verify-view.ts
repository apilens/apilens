// What `/verify` shows for each answer about a code (Figma V2–V19): the message under the boxes,
// what the primary button does, and how the boxes look. Pure, so every state is unit-tested
// without a browser; the component only renders it.

import {
  EXPIRED_MESSAGE,
  LOCKED_MESSAGE,
  USED_MESSAGE,
  VERIFY_NETWORK_MESSAGE,
  oldCodeMessage,
  verifyErrorMessage,
  verifyRateLimitMessage,
  wrongCodeMessage,
} from "./email-verify";

/** The problem on screen, from the last verify, resend or passkey attempt. */
export type VerifyProblem =
  | { kind: "invalid_code"; left: number | null }
  /** `resent`: this tab asked for a newer code, so the typed one is most likely the older one. */
  | { kind: "code_used"; resent: boolean; left: number | null }
  | { kind: "code_expired" }
  | { kind: "too_many_attempts" }
  | { kind: "rate_limited" }
  | { kind: "network" }
  | { kind: "error"; code: string }
  | { kind: "resend"; message: string }
  | { kind: "passkey"; message: string };

export interface VerifyView {
  /** The line under the boxes, or null. */
  message: string | null;
  /** The primary button: check the code, ask for a new one, or try the same check again. */
  primary: "verify" | "new_code" | "retry";
  /** Red boxes. */
  invalid: boolean;
  /** Dimmed boxes nothing can be typed into (the code is spent). */
  locked: boolean;
  /** Clear the boxes (and refocus) instead of keeping the digits for another look. */
  clear: boolean;
  /** The "Didn't get a code? Resend" row; hidden while the primary button already sends one. */
  resendRow: boolean;
  /** The primary button can be pressed (verify also needs six digits). */
  enabled: boolean;
}

/**
 * The view for `problem`. `wait` is the seconds left of a verify rate limit (429 `rate_limited`);
 * the message counts it down and Verify stays off until it reaches 0.
 */
export function verifyView(problem: VerifyProblem | null, wait = 0): VerifyView {
  const base: VerifyView = { message: null, primary: "verify", invalid: false, locked: false, clear: false, resendRow: true, enabled: wait <= 0 };
  switch (problem?.kind) {
    case undefined:
      return base;
    case "invalid_code":
      // 87:1065 / V4: red and shaking, then the boxes clear; Verify waits for new digits.
      return { ...base, message: wrongCodeMessage(problem.left), invalid: true, clear: true, enabled: false };
    case "code_used":
      // V7: an older code after a resend reads as a wrong code pointing at the newest email.
      if (problem.resent) return { ...base, message: oldCodeMessage(problem.left), invalid: true, clear: true, enabled: false };
      // V14: used elsewhere (its link); only a new code signs in here.
      return { ...base, message: USED_MESSAGE, primary: "new_code", invalid: true, resendRow: false, enabled: true };
    case "code_expired":
      // V6: the digits stay, red; the way on is a new code.
      return { ...base, message: EXPIRED_MESSAGE, primary: "new_code", invalid: true, resendRow: false, enabled: true };
    case "too_many_attempts":
      // V5: locked and emptied; the way on is a new code.
      return { ...base, message: LOCKED_MESSAGE, primary: "new_code", locked: true, clear: true, resendRow: false, enabled: true };
    case "rate_limited":
      // V19: the digits stay; Verify comes back by itself when the wait runs out.
      return { ...base, message: verifyRateLimitMessage(wait), enabled: wait <= 0 };
    case "network":
      // V17: nothing was checked, so the digits stay and the button tries the same code again.
      return { ...base, message: VERIFY_NETWORK_MESSAGE, primary: "retry", enabled: true };
    case "error":
      // V18: the digits stay and Verify sends them again.
      return { ...base, message: verifyErrorMessage(problem.code), enabled: true };
    case "resend":
    case "passkey":
      return { ...base, message: problem.message };
  }
}

/**
 * Whether typing new digits clears `problem`: an error about the last code does (wrong, older,
 * unreachable, failed); a dead code (used elsewhere, expired, locked) does not, since only a new
 * code helps.
 */
export function clearsOnTyping(problem: VerifyProblem): boolean {
  switch (problem.kind) {
    case "invalid_code":
    case "network":
    case "error":
      return true;
    case "code_used":
      return problem.resent;
    default:
      return false;
  }
}
