"use server";

// Server Action of the account Preferences section's "Emails" card: turns the optional emails on
// or off (`PATCH /users/me` `{preferences: {security_emails, team_emails}}`). The input is
// re-checked (a Server Action is a public POST endpoint) and failures answer a sentence to show,
// never a raw error.
import { revalidatePath } from "next/cache";
import { type EmailPreferences, emailPreferences } from "@/lib/email-preferences";
import { identity, isApiError } from "@/lib/identity";
import { saveError } from "@/lib/onboarding-save";
import { withActionSession } from "@/lib/server-session";

export type SaveEmailPreferencesResult = { ok: true; saved: EmailPreferences } | { ok: false; error: string; code?: string };

/** Saves which optional emails the user gets. */
export async function saveEmailPreferences(prefs: EmailPreferences): Promise<SaveEmailPreferencesResult> {
  if (typeof prefs?.security_emails !== "boolean" || typeof prefs?.team_emails !== "boolean") {
    return { ok: false, error: saveError("invalid_request"), code: "invalid_request" };
  }
  const checked = { security_emails: prefs.security_emails, team_emails: prefs.team_emails };
  return withActionSession(async (session) => {
    try {
      const user = await session.call((o) => identity().updateMe({ preferences: checked }, o));
      revalidatePath("/settings/preferences");
      return { ok: true, saved: emailPreferences(user.preferences) };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: saveError(err.code), code: err.code };
    }
  });
}
