// Onboarding's own steps around the organization: "What's your name?" (any account without a
// name, before anything else) and "Invite your team" (#336, after creating an organization).
// Client-safe.
import { safeNext } from "./safe-next";

export const ONBOARDING_INVITE_PATH = "/onboarding/invite";

/** The invite step for the new organization `org`, then on to `next`. */
export function invitePath(org: string, next: string): string {
  return `${ONBOARDING_INVITE_PATH}?${new URLSearchParams({ org, next: safeNext(next, "/") })}`;
}

export const ONBOARDING_NAME_PATH = "/onboarding/name";

/** The name step, then on to `next`. */
export function namePath(next: string): string {
  return `${ONBOARDING_NAME_PATH}?${new URLSearchParams({ next: safeNext(next, "/") })}`;
}
