// Where a signed-in user lands at `/` (#310), decided from `GET /users/me/context`. Pure, so the
// branches (signed out is handled by the caller) can be unit tested.
import { HOME_VIEW, type ViewSlug } from "./data";
import type { ContextOrg, HomeScreen, UserContext } from "./identity";
import { parseHome } from "./onboarding-save";
import { projectSectionHref } from "./project-settings";
import { ORGANIZATIONS_PATH, projectHref } from "./routes";
import { findProject, orgHome } from "./scope";

/** The one onboarding page. */
export function onboardingPath(): "/onboarding/welcome" {
  return "/onboarding/welcome";
}

/** Where Welcome lands after joining `org`: its first project, or the organization when it has none. */
export function landingAfterJoin(org: ContextOrg): string {
  return orgHome(org, HOME_VIEW);
}

/** The view each home screen (`preferences.home`, picked in Account settings) opens (#994). */
export const HOME_SCREEN_VIEW: Readonly<Record<HomeScreen, ViewSlug>> = {
  endpoints: "traffic",
  requests: "explore",
  // Errors is "Coming soon": until it ships, Exceptions opens Traffic.
  exceptions: "traffic",
};

/** The home screens Account settings offers. */
export const HOME_SCREEN_CHOICES: readonly { id: HomeScreen; label: string; help: string }[] = [
  { id: "endpoints", label: "Slow or failing endpoints", help: "Every API, with its latency and error rate. Opens Traffic." },
  { id: "requests", label: "Requests across services", help: "One request, followed through every service. Opens Explore." },
];

/** The view a project opens on: the one the user's home screen maps to, else the default. */
export function homeView(ctx: UserContext): string {
  const home = parseHome(ctx.user.preferences?.home);
  return home ? HOME_SCREEN_VIEW[home] : HOME_VIEW;
}

/** Settings > SDK setup: the install steps for every SDK, and each app's last report (#817). */
export function sdkSetupPath(project: string): string {
  return projectSectionHref(project, { slug: "sdk" });
}

/** Where a project without any ingested data opens: the Connect an app wizard, under Apps. */
export function connectPath(project: string): string {
  return projectHref(project, "apps", "new");
}

/** The organization the shell falls back to: the last project's when still visible, else the first one. */
export function lastOrg(ctx: UserContext): ContextOrg | undefined {
  const last = ctx.last_project_slug ? findProject(ctx, ctx.last_project_slug) : undefined;
  return last?.org ?? ctx.orgs[0];
}

/**
 * Where `/org` goes: the organizations list, like `/`; onboarding without an organization. It
 * never opens one organization by itself.
 */
export function orgLanding(ctx: UserContext): string {
  return ctx.orgs.length > 0 ? ORGANIZATIONS_PATH : onboardingPath();
}

/**
 * Landing page for a signed-in user (`/`, and the sign-in pages when already signed in):
 * onboarding without an organization, or while onboarding is unfinished and no project exists
 * yet; otherwise the organizations list (`/organizations`). It never opens a specific
 * organization or project by itself: the user picks one. An explicit `next` (a deep link, an
 * invitation) is honoured by the callers before this.
 */
export function landingFor(ctx: UserContext): string {
  if (ctx.orgs.length === 0) return onboardingPath();
  const hasProject = ctx.orgs.some((o) => o.projects.length > 0);
  if (!hasProject && !ctx.onboarding?.completed) return onboardingPath();
  return ORGANIZATIONS_PATH;
}
