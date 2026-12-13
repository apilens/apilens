// Onboarding's name step: "What's your name?", for any account without a name, before anything
// else. Client-safe.
import { safeNext } from "./safe-next";

export const ONBOARDING_NAME_PATH = "/onboarding/name";

/** The name step, then on to `next`. */
export function namePath(next: string): string {
  return `${ONBOARDING_NAME_PATH}?${new URLSearchParams({ next: safeNext(next, "/") })}`;
}
