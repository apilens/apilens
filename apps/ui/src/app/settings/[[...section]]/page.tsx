import { emailPreferences } from "@/lib/email-preferences";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AccountSettings } from "@/components/account-settings";
import { SessionsSettings } from "@/components/account-settings/sessions";
import { DeleteAccount } from "@/components/account/delete-account";
import { PreferencesSettings } from "@/components/account/home-screen";
import { ProfileSettings } from "@/components/account/profile";
import { TwoFactorSettings } from "@/components/account/two-factor-settings";
import { PasskeysCard } from "@/components/security/passkeys";
import { getContext, getSession } from "@/lib/auth/server";
import { ACCOUNT_SETTINGS, type AccountSection, accountSection, accountSectionHref } from "@/lib/account-settings";
import { parseHome } from "@/lib/onboarding-save";
import { type Passkey, type SessionInfo, type TwoFactorStatus, type UserContext, identity, isApiError } from "@/lib/identity";
import { ownedOrgs } from "@/lib/profile";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import { resolveTimeZone } from "@/lib/time-zone";
import { orgNames, requiringOrgs } from "@/lib/two-factor-required";

type Params = { section?: string[] };
type Search = Record<string, string | string[] | undefined>;

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const found = accountSection((await params).section);
  return { title: found ? `${found.label} · ${ACCOUNT_SETTINGS.label}` : ACCOUNT_SETTINGS.label };
}

/** `GET /users/me/sessions`: the signed-in user's live sessions. */
async function loadSessions(next: string): Promise<SessionInfo[]> {
  const session = await getSession();
  try {
    return (await session.call((o) => identity().listSessions(o))).sessions;
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    throw err;
  }
}

/** `GET /auth/2fa/status` for the Security section (#342). */
async function loadTwoFactor(next: string): Promise<TwoFactorStatus> {
  const session = await getSession();
  try {
    return await session.call((o) => identity().twoFactorStatus(o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    throw err;
  }
}

/** `GET /users/me/passkeys`, or null when identity could not answer (the card says so). */
async function loadPasskeys(next: string): Promise<Passkey[] | null> {
  const session = await getSession();
  try {
    const { passkeys } = await session.call((o) => identity().listMyPasskeys(o));
    return passkeys ?? [];
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return null;
    throw err;
  }
}

/** The section's own content under its title; null for sections still to come. */
async function sectionContent(section: AccountSection, context: UserContext, search: Search) {
  const next = accountSectionHref(section);
  if (section.slug === "") return <ProfileSettings user={context.user} />;
  if (section.slug === "preferences") {
    return <PreferencesSettings home={parseHome(context.user.preferences?.home)} emails={emailPreferences(context.user.preferences)} />;
  }
  if (section.slug === "danger") return <DeleteAccount email={context.user.email} owned={ownedOrgs(context.orgs)} />;
  if (section.slug === "sessions") {
    const sessions = await loadSessions(next);
    // `now` and the zone are taken here so server and browser render the same text.
    return <SessionsSettings sessions={sessions} now={Date.now()} tz={resolveTimeZone(context.user.preferences)} search={search} />;
  }
  if (section.slug === "security") {
    // One after the other: each call may refresh the session, and refreshes must not race.
    const twoFactor = await loadTwoFactor(next);
    const passkeys = await loadPasskeys(next);
    const requiring = requiringOrgs(context.orgs);
    const requiredBy = requiring.length > 0 ? orgNames(requiring) : null;
    return (
      <>
        <TwoFactorSettings initial={twoFactor} email={context.user.email ?? null} requiredBy={requiredBy} passkeyCount={passkeys?.length ?? 0} />
        <PasskeysCard initial={passkeys} requiredBy={requiredBy} totpOn={twoFactor.enabled} />
      </>
    );
  }
  return null;
}

// Account scope: the signed-in user's own settings, no organization or project in the
// breadcrumb. Sections without content yet show only their title.
export default async function AccountSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<Params>;
  searchParams: Promise<Search>;
}) {
  const section = accountSection((await params).section);
  if (!section) notFound();
  const context = await getContext(accountSectionHref(section));
  const content = await sectionContent(section, context, await searchParams);
  // The shell and the section menu come from `../layout.tsx` (#1051); this is the content pane.
  return <AccountSettings section={section}>{content}</AccountSettings>;
}
