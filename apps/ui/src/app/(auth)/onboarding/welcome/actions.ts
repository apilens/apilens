"use server";

// The Welcome screen's Server Actions: save the name, then join an organization (an invitation,
// or one the user already belongs to) or create one with its first project. Each one finishes onboarding and answers where the browser goes. A Server Action is a
// public POST endpoint, so every input is checked here, and failures answer a sentence to show.
import { createOrg, createProjectIn } from "@/lib/create-scope";
import { HOME_VIEW } from "@/lib/data";
import { type OnboardingAnswers, type UserContext, identity, isApiError } from "@/lib/identity";
import { withSetupReminder } from "@/lib/install";
import { invitationsError } from "@/lib/invitations";
import { joinError } from "@/lib/join-org";
import { landingAfterJoin } from "@/lib/landing";
import { saveError, savedAnswers } from "@/lib/onboarding-save";
import { type CreateOrgResult, ORG_SLUG, createOrgError } from "@/lib/org-slug";
import { checkName } from "@/lib/profile";
import { orgHref, projectHref } from "@/lib/routes";
import { type ServerSession, withActionSession } from "@/lib/server-session";
import { FIRST_PROJECT } from "@/lib/welcome";

export type ActionResult = { ok: true } | { ok: false; error: string };
export type JoinResult = { ok: true; href: string } | { ok: false; error: string };
/** Create also answers `projectFailed` when the organization was made but its project was not. */
export type CreateResult = { ok: true; href: string; org: string; projectFailed?: boolean } | Extract<CreateOrgResult, { ok: false }>;

/** The step stored once onboarding is finished (`users.OnboardingStepDone`). */
const DONE_STEP = "done";
/** How the messages name an organization when the screen knows only its address. */
const THIS_ORG = "this organization";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Saves the full name on the account (`PATCH /users/me`). */
export async function saveName(name: string): Promise<ActionResult> {
  const checked = checkName(typeof name === "string" ? name : "");
  if (!checked.ok) return checked;
  return withActionSession(async (session) => {
    try {
      await session.call((o) => identity().updateMe({ name: checked.name }, o));
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: saveError(err.code) };
    }
  });
}

/**
 * Finishes onboarding on the organization the user is now in. A failed save is not a failed
 * sign-up: the organization is theirs either way, so Welcome shows once more rather than
 * reporting a problem the user cannot act on.
 */
async function complete(session: ServerSession, answers: OnboardingAnswers): Promise<void> {
  try {
    await session.call((o) => identity().updateOnboarding({ step: DONE_STEP, completed: true, answers }, o));
  } catch (err) {
    if (!isApiError(err)) throw err;
  }
}

/**
 * Finishes onboarding on `slug` and says where to land: the project an invitation accepted at its
 * emailed link gave a role on (#809, saved as `project_slug`), else the organization's first
 * project, else the organization itself.
 */
async function land(session: ServerSession, ctx: UserContext, slug: string): Promise<JoinResult> {
  const org = ctx.orgs.find((o) => o.slug === slug);
  if (!org) return { ok: false, error: joinError("forbidden", THIS_ORG) };
  const saved = savedAnswers(ctx).project_slug;
  const granted = saved ? org.projects.find((p) => p.slug === saved) : undefined;
  await complete(session, { org_slug: slug });
  return { ok: true, href: granted ? projectHref(granted.slug, HOME_VIEW) : landingAfterJoin(org) };
}

/**
 * Opens the organization `slug`, which the user must already belong to. There is no joining here:
 * verified-domain join was removed, so the only way into a new organization is an invitation.
 */
export async function continueToOrganization(slug: string): Promise<JoinResult> {
  if (typeof slug !== "string" || !ORG_SLUG.test(slug)) return { ok: false, error: joinError("forbidden", THIS_ORG) };
  return withActionSession(async (session) => {
    try {
      const ctx = await session.call((o) => identity().context(o));
      if (!ctx.orgs.some((o) => o.slug === slug)) return { ok: false, error: joinError("forbidden", THIS_ORG) };
      return await land(session, ctx, slug);
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: joinError(err.code, THIS_ORG) };
    }
  });
}

/** Accepts the pending invitation `id` and opens the organization it is to. */
export async function acceptInvitation(id: string): Promise<JoinResult> {
  if (typeof id !== "string" || !UUID.test(id)) return { ok: false, error: invitationsError("invite_expired") };
  return withActionSession(async (session) => {
    try {
      const org = await session.call((o) => identity().acceptMyInvitation(id, o));
      return await land(session, await session.call((o) => identity().context(o)), org.slug);
    } catch (err) {
      if (!isApiError(err)) throw err;
      // 409 `invitation_not_pending` (already accepted, revoked or expired) and 404 (someone
      // else's, or gone) both mean the card is stale; the screen reloads the list with the message.
      if (err.code === "invitation_not_pending" || err.status === 404) return { ok: false, error: invitationsError("invite_expired") };
      return { ok: false, error: joinError(err.code, THIS_ORG) };
    }
  });
}

/**
 * Creates the organization and its first project, then finishes onboarding. A failed project is
 * not a failed sign-up: the organization exists, so the user lands on it and its empty state
 * offers "Create your first project".
 */
export async function createOrganization(name: string, slug: string, projectName: string, projectSlug: string): Promise<CreateResult> {
  // Checked before anything is created: a bad project would otherwise leave an organization with
  // no project behind it. The same bounds as `createProjectIn`'s schema.
  const projectTitle = typeof projectName === "string" ? projectName.trim() : "";
  if (!projectTitle || [...projectTitle].length > 100 || typeof projectSlug !== "string" || !ORG_SLUG.test(projectSlug)) {
    return { ok: false, code: "invalid_request", error: createOrgError("invalid_request") };
  }
  const org = await createOrg(name, slug, true);
  if (!org.ok) return org;
  const envs = [...FIRST_PROJECT.environments];
  let project = await createProjectIn(org.slug, projectTitle, projectSlug, envs, true);
  // Project addresses are unique per deployment (the `projects_slug_active` index is on `slug`
  // alone), so the address checked a moment ago can be taken by the time of the click: then take
  // the first address the API offers, under the name the user gave. A second failure keeps the
  // path below.
  if (!project.ok && "suggestions" in project && project.suggestions[0]) {
    project = await createProjectIn(org.slug, projectTitle, project.suggestions[0], envs);
  }
  const answers: OnboardingAnswers = project.ok ? { org_slug: org.slug, project_slug: project.slug } : { org_slug: org.slug };
  await withActionSession((session) => complete(session, answers));
  if (!project.ok) return { ok: true, href: orgHref(org.slug), org: org.slug, projectFailed: true };
  // The project is brand new and nothing sends to it yet, so it opens with the reminder to install
  // the SDK (#333). Only here: joining an existing organization lands on a project someone else
  // has already instrumented, and the org page above has no reminder to show.
  return { ok: true, href: withSetupReminder(projectHref(project.slug, HOME_VIEW)), org: org.slug };
}
