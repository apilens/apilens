// The Repository connection (Incidents v2): the sentences the pages show for the API's error
// codes, and the checks on what GitHub and GitLab send the browser back with. The server stays the
// authority; these only spare a round trip. Pure; safe in Client Components and Server Actions.
import type { OrgRole } from "./identity";

/** Owners and admins connect or remove an organization's repositories (`org.manage`). */
export function canManageRepositories(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** The sentence a page shows for an API error `code`. */
export function repositoryError(code: string): string {
  switch (code) {
    case "github_app_not_created":
      return "This install has no GitHub App yet. An instance admin creates it first.";
    case "github_app_exists":
      return "This install already has a GitHub App.";
    case "invalid_state":
      return "That link isn’t valid or has expired. Start again.";
    case "installation_not_found":
      return "GitHub doesn’t recognise that installation of this install’s GitHub App, or your GitHub account can’t access it.";
    case "installation_taken":
      return "Another organization already connected that installation.";
    case "repository_connection_not_found":
      return "This organization hasn’t connected its repositories yet.";
    case "repository_connection_broken":
      return "GitHub or GitLab no longer honours this organization’s connection. Connect again.";
    case "repository_not_connected":
      return "That repository isn’t one the connection grants.";
    case "github_unavailable":
      return "GitHub couldn’t be reached or refused the request. Try again shortly.";
    case "access_denied":
      return "GitLab didn’t authorize the application. Connect again to retry.";
    case "gitlab_unavailable":
      return "GitLab couldn’t be reached or refused the request. Try again shortly.";
    case "invalid_request":
    case "validation_failed":
      return "Some values weren’t accepted. Check them and try again.";
    case "forbidden":
      return "You don’t have permission to do this.";
    case "not_found":
      return "This no longer exists, or you’re no longer a member.";
    case "rate_limited":
      return "Too many changes in a row. Wait a moment and try again.";
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}

/**
 * What GitHub redirects back to `/github/installed` with after an installation: the installation
 * id, the `code` of the user authorization the admin granted while installing (it proves their
 * GitHub user can access the installation) and the `state` of the install link
 * (`<org slug>.<sealed>`). Null when any is unusable.
 */
export function parseInstalled(
  installationId: unknown,
  code: unknown,
  state: unknown,
): { org: string; installationId: number; code: string; state: string } | null {
  if (typeof installationId !== "string" || !/^[1-9][0-9]{0,17}$/.test(installationId)) return null;
  if (typeof code !== "string" || code.length === 0 || code.length > 256) return null;
  const org = orgOfState(state, 2048);
  if (!org || typeof state !== "string") return null;
  return { org, installationId: Number(installationId), code, state };
}

/** The organization slug in front of a state value (`<org slug>.<sealed>`); null when unusable. */
function orgOfState(state: unknown, maxLength: number): string | null {
  if (typeof state !== "string" || state.length > maxLength) return null;
  const dot = state.indexOf(".");
  const org = dot > 0 ? state.slice(0, dot) : "";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(org) || dot === state.length - 1) return null;
  return org;
}

/**
 * What GitLab redirects back to `/gitlab/authorized` with after the admin authorized the OAuth
 * application: the code and the `state` of the authorize URL (`<org slug>.<sealed>`). Null when
 * either is unusable.
 */
export function parseGitLabAuthorized(code: unknown, state: unknown): { org: string; code: string; state: string } | null {
  if (typeof code !== "string" || code.length === 0 || code.length > 512) return null;
  const org = orgOfState(state, 4096);
  if (!org || typeof state !== "string") return null;
  return { org, code, state };
}

/** A GitHub host for the manifest flow: https://github.com or an Enterprise Server's origin. */
export function checkGitHubBaseUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  return checkBaseUrl(raw, "GitHub", "https://github.com");
}

/** A GitLab host for the OAuth application: https://gitlab.com or a self-managed instance's origin. */
export function checkGitLabBaseUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  return checkBaseUrl(raw, "GitLab", "https://gitlab.com");
}

function checkBaseUrl(raw: string, host: string, example: string): { ok: true; url: string } | { ok: false; error: string } {
  const value = raw.trim();
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return { ok: false, error: `Enter the address of your ${host}, like ${example}.` };
  }
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return { ok: false, error: "The address must use https." };
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) {
    return { ok: false, error: `Use only the origin, like https://${host.toLowerCase()}.example.com, without a path.` };
  }
  return { ok: true, url: u.origin };
}
