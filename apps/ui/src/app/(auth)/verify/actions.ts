"use server";

// The code page's Server Action: saves the name typed on the create-account form once the code
// has signed the new account in. A Server Action is a public POST endpoint, so the input is
// checked here.
import { identity, isApiError } from "@/lib/identity";
import { checkName } from "@/lib/profile";
import { withActionSession } from "@/lib/server-session";

/**
 * Sets the account's name to `name` unless it already has one: the create-account form also
 * signs existing accounts in, and a name typed there must never replace the one they chose.
 * Answers whether the account has a name now; `false` (none was typed, or the save failed) sends
 * the user to the name step (`/onboarding/name`) before anything else.
 */
export async function saveNameIfMissing(name: string | null): Promise<boolean> {
  const checked = checkName(typeof name === "string" ? name : "");
  return withActionSession(async (session) => {
    try {
      const me = await session.call((o) => identity().me(o));
      if (me.name?.trim()) return true;
      if (!checked.ok) return false;
      await session.call((o) => identity().updateMe({ name: checked.name }, o));
      return true;
    } catch (err) {
      if (!isApiError(err)) throw err;
      return false;
    }
  });
}
