// The account's optional emails (`/settings/preferences` → Emails): each is on unless turned off.

/** Which optional emails the user gets. */
export type EmailPreferences = {
  /** Project change and API key expiry emails to project admins. */
  security_emails: boolean;
  /** "Someone you invited joined". */
  team_emails: boolean;
};

/** The email preferences of stored preferences; a missing one means on. */
export function emailPreferences(p: Record<string, unknown> | null | undefined): EmailPreferences {
  return { security_emails: p?.security_emails !== false, team_emails: p?.team_emails !== false };
}
