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
  /** The tab came back after the code's 15 minutes (V20): said up front, before anything is typed. */
  | { kind: "stale" }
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
    case "stale":
      // V20: the warning is a notice above the boxes (the page shows it); the way on is a new code.
      return { ...base, primary: "new_code", locked: true, clear: true, resendRow: false, enabled: true };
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

/** The two lists of other ways in: "Didn't get the email?" (V10) and "Try another way" (94:1042). */
export type VerifyWaysScreen = "help" | "other";

export interface VerifyWay {
  key: "new_code" | "passkey" | "email";
  label: string;
  hint: string;
  /** Not available yet (a new code inside the resend wait). */
  disabled: boolean;
}

/**
 * The rows of a ways screen, in the design's order. `resendIn` is the seconds left before another
 * code can be sent; `passkeys` whether this browser can use one (the row is left out otherwise).
 */
export function verifyWays(screen: VerifyWaysScreen, { email, resendIn, passkeys }: { email: string; resendIn: number; passkeys: boolean }): VerifyWay[] {
  const wait = resendIn > 0 ? `Available in ${clock(resendIn)}. ` : "";
  const newCode: VerifyWay = {
    key: "new_code",
    label: "Send a new code",
    hint: screen === "help" ? `${wait}The old code stops working.` : `${wait || `To ${email}. `}The old code stops working.`,
    disabled: resendIn > 0,
  };
  const passkey: VerifyWay = { key: "passkey", label: "Use a passkey", hint: "If you saved one on this device", disabled: false };
  const other: VerifyWay = {
    key: "email",
    label: "Use a different email",
    hint: screen === "help" ? "Fix a typo or try your work address" : "Start again with another address",
    disabled: false,
  };
  const rows = screen === "help" ? [newCode, other, passkey] : [newCode, passkey, other];
  return passkeys ? rows : rows.filter((r) => r.key !== "passkey");
}

/** Title and lead of a ways screen. */
export function verifyWaysCopy(screen: VerifyWaysScreen, email: string): { title: string; lead: string } {
  return screen === "help"
    ? { title: "Didn’t get the email?", lead: "It can take a minute. Check your spam or promotions folder, and make sure the address is right." }
    : { title: "Try another way", lead: `Choose how to get into ${email}.` };
}

/** `m:ss`. */
function clock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** What a sign-in from an invitation joins (V25, V26). */
export interface InviteJoin {
  orgName: string;
  /** The one project the invitation gives a role on, if exactly one. */
  projectName?: string;
}

/** The notice above the boxes when the sign-in comes from an invitation (V25). */
export function inviteJoinNotice(join: InviteJoin): string {
  return join.projectName ? `After this you’ll join ${join.projectName} at ${join.orgName}.` : `After this you’ll join ${join.orgName}.`;
}

/** The Verify button's label while the code is checked and the invitation accepted (V26). */
export function inviteJoinBusy(join: InviteJoin): string {
  return `Joining ${join.projectName ?? join.orgName}`;
}
