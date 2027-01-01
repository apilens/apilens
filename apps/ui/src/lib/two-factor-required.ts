// Organizations that require two-factor authentication (Figma 115:4481, 115:4303, 117:10919–11080,
// 115:8368): which of the user's organizations require it, where a restricted session is sent,
// and the words of the required-setup screen. Identity stays the authority (the session itself
// is restricted until a second factor exists); these only shape what it answers. Pure.
import type { UserContext } from "./identity";
import { RECOVERED_SETUP_PATH } from "./recovery-client";
import { safeNext } from "./safe-next";

/** The full-screen setup a restricted session is sent to before the app. */
export const REQUIRED_SETUP_PATH = "/two-factor-required";

type Org = Pick<UserContext["orgs"][number], "name" | "slug" | "require_two_factor">;

/** The user's organizations that require two-factor authentication, by name as the context lists them. */
export function requiringOrgs<T extends Org>(orgs: readonly T[]): T[] {
  return orgs.filter((o) => o.require_two_factor === true);
}

/** "Acme", "Acme and Globex", "Acme, Globex and Initech". */
export function orgNames(orgs: readonly Pick<Org, "name">[]): string {
  const names = orgs.map((o) => o.name);
  if (names.length <= 1) return names[0] ?? "Your organization";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Where a page should send this context instead of rendering: the required setup while the
 * session is restricted (keeping where the user was going; after a recovery, with its wording),
 * nothing otherwise.
 */
export function requiredSetupRedirect(ctx: Pick<UserContext, "two_factor_setup_required">, next: string): string | null {
  if (ctx.two_factor_setup_required !== true) return null;
  const path = next.split("?")[0];
  if (path === REQUIRED_SETUP_PATH) return null;
  // A recovery that turned two-factor off lands on "set it up again" (R9); a required org makes
  // that setup the way in, with the recovery wording (R10), and then goes on to the app.
  if (path === RECOVERED_SETUP_PATH) return `${REQUIRED_SETUP_PATH}?${new URLSearchParams({ reason: "recovered", next: "/" })}`;
  return `${REQUIRED_SETUP_PATH}?${new URLSearchParams({ next: safeNext(next, "/") })}`;
}

/** Where the required setup continues to: a same-origin path from `?next=` (never the setup itself), or home. */
export function requiredSetupNext(raw: unknown): string {
  const next = safeNext(raw, "/");
  return next.startsWith(REQUIRED_SETUP_PATH) ? "/" : next;
}

/** The required-setup intro: O1 after sign-in, R10 after recovering the account turned 2FA off. */
export function requirementCopy(
  orgs: readonly Org[],
  memberOf: number,
  recovered = false,
): { title: string; lead: string; chip: string; chipLine: string | null } {
  const names = orgNames(requiringOrgs(orgs));
  const others = memberOf > requiringOrgs(orgs).length ? "Other organizations you belong to are not affected." : null;
  if (recovered) {
    return {
      title: "Set up two-factor to continue",
      lead: `${names} ${requiringOrgs(orgs).length > 1 ? "require" : "requires"} two-step verification. You turned it off to recover your account, so set it up again on your new phone.`,
      chip: `Required by ${names}`,
      chipLine: others,
    };
  }
  return {
    title: `${names} ${requiringOrgs(orgs).length > 1 ? "require" : "requires"} two-step verification`,
    lead: `${names} ${requiringOrgs(orgs).length > 1 ? "ask" : "asks"} every member to use an authenticator app when signing in. It takes about a minute.`,
    chip: `Required by ${names}`,
    chipLine: others,
  };
}

/**
 * Whether turning the authenticator app off would leave no second factor while an organization
 * requires one (115:29242): it is then refused, and the card says why.
 */
export function turnOffBlocked(requiredBy: string | null, passkeys: number): boolean {
  return requiredBy !== null && passkeys === 0;
}

/** Whether removing a passkey would leave no second factor while an organization requires one (116:12349). */
export function passkeyRemovalBlocked(requiredBy: string | null, totpOn: boolean, passkeys: number): boolean {
  return requiredBy !== null && !totpOn && passkeys <= 1;
}
