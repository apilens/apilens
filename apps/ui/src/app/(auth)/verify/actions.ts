"use server";

// The code page's Server Action: whether the account the code just signed in has a name yet. A
// Server Action is a public POST endpoint; this one takes no input and reads only the session's
// own account.
import { identity, isApiError } from "@/lib/identity";
import { withActionSession } from "@/lib/server-session";

/**
 * Whether the signed-in account has a name. One without (a new address: Google and SSO accounts
 * arrive with a name from their provider) is sent to the name step (`/onboarding/name`) before
 * anything else, so it is asked once, after the code.
 */
export async function accountHasName(): Promise<boolean> {
  return withActionSession(async (session) => {
    try {
      const me = await session.call((o) => identity().me(o));
      return Boolean(me.name?.trim());
    } catch (err) {
      if (!isApiError(err)) throw err;
      return false;
    }
  });
}
