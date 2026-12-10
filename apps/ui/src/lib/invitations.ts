// Pending invitations (#346): the resend cooldown, expiry and the sentences
// `/org/<org>/team` shows. The rules mirror internal/controlplane/orgs/invitations.go
// (an invitation is emailed at most once every 5 minutes, counted from `resent_at`, else
// `created_at`) so the Resend button counts down instead of failing; the server stays the
// authority and answers `rate_limited` with `retry_after`. Pure; safe in Client Components and
// Server Actions alike.
//
// Also the invitation landing (`/invite/{token}`, #337): who signs in where, what accepting does
// and how an invited user's Welcome screen starts from the saved organization.
import type { ContextOrg, ContextProject, Invitation, InvitationAccepted, InvitationPreview, UpdateOnboardingRequest, UserContext } from "./identity";
import { homeView } from "./landing";
import { orgHome } from "./scope";
import { zoned } from "./time-zone";
import { projectHref } from "./routes";

/** The least time between two emails of one invitation (`orgs.ResendCooldown`). */
export const RESEND_COOLDOWN_MS = 5 * 60_000;

/** When `inv` was last emailed. */
export function lastSentAt(inv: Pick<Invitation, "created_at" | "resent_at">): number {
  return Date.parse(inv.resent_at ?? inv.created_at);
}

/** Milliseconds until `inv` can be resent at `now` (0 when it can be now). */
export function resendWait(inv: Pick<Invitation, "created_at" | "resent_at">, now: number): number {
  const last = lastSentAt(inv);
  if (Number.isNaN(last)) return 0;
  return Math.max(0, last + RESEND_COOLDOWN_MS - now);
}

/** A wait as `m:ss`, rounded up to the second (`4:05`, `0:09`). */
export function formatWait(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Whether the emailed link of `inv` stopped working at `now` (it can still be resent). */
export function isExpired(inv: Pick<Invitation, "expires_at">, now: number): boolean {
  const at = Date.parse(inv.expires_at);
  return !Number.isNaN(at) && at <= now;
}

const DAY: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };

/** A day in `tz`, the same on the server and in every browser. */
export function formatDay(iso: string, tz: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "Unknown" : zoned("en", DAY, tz).format(at);
}

/** Who sent `inv`: their name, their email when they have none, or a dash once they are gone. */
export function inviterName(inv: Pick<Invitation, "invited_by">): string {
  const by = inv.invited_by;
  if (!by) return "—";
  return by.name.trim() || by.email;
}

/** The sentence the invitations page shows for an API error `code`. */
export function invitationsError(code: string): string {
  switch (code) {
    case "invite_expired":
      return "That invitation was already accepted or revoked. The list has been refreshed.";
    case "rate_limited":
      return "That invitation was emailed a moment ago. Wait a few minutes before resending it.";
    case "forbidden":
      return "Only owners and admins can manage invitations.";
    case "not_found":
      return "This organization no longer exists, or you’re no longer a member.";
    case "invalid_request":
    case "validation_failed":
    case "bad_request":
      return "Some values weren’t accepted. Check them and try again.";
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}

// --- Invitation landing (#337) ---

/** The finished onboarding step (`users.OnboardingStepDone`): joining is all of an invited user's. */
const DONE_STEP = "done";

/** The landing page of an invitation token. */
export function invitePath(token: string): string {
  return `/invite/${encodeURIComponent(token)}`;
}

/**
 * The invitation token in `next` when it is an invitation landing, else undefined. Used to accept
 * the invitation as part of verifying the emailed code, so the landing is not shown twice.
 *
 * Deliberately strict: only a single-segment path under `/invite/`, so a protocol-relative or
 * absolute URL (`//invite/x`, `https://elsewhere/invite/x`) and a nested path never match.
 */
export function inviteTokenFromNext(next: string | undefined | null): string | undefined {
  if (!next || !next.startsWith("/invite/") || next.startsWith("//")) return undefined;
  const rest = next.slice("/invite/".length).split(/[?#]/)[0];
  if (!rest) return undefined;
  let token: string;
  try {
    token = decodeURIComponent(rest);
  } catch {
    return undefined;
  }
  return token.includes("/") && !rest.includes("%2F") && !rest.includes("%2f") ? undefined : token;
}

/** The Route Handler that accepts an invitation as the signed-in user. */
export function acceptPath(token: string): string {
  return `/api/invitations/${encodeURIComponent(token)}/accept`;
}

/**
 * Where "Accept invitation" sends a signed-out visitor: sign in when this device remembers an
 * account (#314), else sign up. Either way they come back to the invitation afterwards.
 */
export function inviteAuthPath(token: string, remembered: boolean): string {
  return `${remembered ? "/sign-in" : "/sign-up"}?${new URLSearchParams({ next: invitePath(token) })}`;
}

/** Why an invitation link no longer works (identity's codes, task 31). */
export type InviteGoneCode = "invite_accepted" | "invite_revoked" | "invite_replaced" | "org_deleted" | "invite_expired";

const GONE_CODES: readonly InviteGoneCode[] = ["invite_accepted", "invite_revoked", "invite_replaced", "org_deleted", "invite_expired"];

/** Problems the landing shows instead of (or under) the invitation. */
export type InviteProblem =
  | InviteGoneCode
  | "invalid_token"
  | "invite_malformed"
  | "invite_email_mismatch"
  | "invite_email_unverified"
  | "rate_limited"
  | "error";

const PROBLEMS: readonly InviteProblem[] = [...GONE_CODES, "invalid_token", "invite_malformed", "invite_email_mismatch", "invite_email_unverified", "rate_limited"];

/** Maps an identity `code` to the problem the landing shows; anything unknown is `error`. */
export function inviteProblem(code: string | null | undefined): InviteProblem {
  return (PROBLEMS as readonly string[]).includes(code ?? "") ? (code as InviteProblem) : "error";
}

/** Whether `problem` means the link no longer works, so the page must be looked up again. */
export function isGone(problem: InviteProblem): problem is InviteGoneCode {
  return (GONE_CODES as readonly string[]).includes(problem);
}

/**
 * Where an invited user lands once onboarding is done: the project the invitation gave them a role
 * on (#809, saved as `answers.project_slug` when it is a project of `org`), else the organization's
 * first project.
 */
export function invitedLanding(ctx: UserContext, org: ContextOrg): string {
  const answers = ctx.onboarding?.answers ?? ctx.user.onboarding?.answers;
  const slug = answers && typeof answers.project_slug === "string" ? answers.project_slug : "";
  const project = slug ? org.projects.find((p) => p.slug === slug) : undefined;
  return project ? projectHref(project.slug, homeView(ctx)) : orgHome(org, homeView(ctx));
}

/** The project of `org` named `name` (an invitation's preview names its projects, #809). */
export function projectNamed(org: ContextOrg, name: string | undefined): ContextProject | undefined {
  return name ? org.projects.find((p) => p.name === name) : undefined;
}

/** The project an invitation names when it carries exactly one project role (#809); else undefined. */
export function invitedProjectName(preview: Pick<InvitationPreview, "projects"> | null | undefined): string | undefined {
  const projects = preview?.projects ?? [];
  return projects.length === 1 ? projects[0].name : undefined;
}

export interface AcceptDeps {
  accept: () => Promise<InvitationAccepted>;
  context: () => Promise<UserContext>;
  updateOnboarding: (patch: UpdateOnboardingRequest) => Promise<unknown>;
  /** The name of the one project the invitation gives a role on, read before accepting (#809). */
  projectName?: string;
}

/**
 * Accepts the invitation and says where the browser goes next. A user still onboarding resumes
 * at Welcome with the organization saved (`answers.org_slug`, and `answers.project_slug` for a
 * project invitation, #809), which Welcome opens instead of creating one. A user who finished
 * onboarding goes straight to that project. Identity errors (`invite_email_mismatch`,
 * `invite_expired`, …) propagate.
 */
export async function acceptInvitation(deps: AcceptDeps): Promise<string> {
  const { org } = await deps.accept();
  let ctx = await deps.context();
  let joined = ctx.orgs.find((o) => o.slug === org.slug);
  let project = joined ? projectNamed(joined, deps.projectName) : undefined;
  // Project grants reach the authorizer through the outbox, a moment after the accept commits.
  for (let i = 0; deps.projectName && !project && i < GRANT_RETRIES; i++) {
    await new Promise((resolve) => setTimeout(resolve, GRANT_RETRY_MS));
    ctx = await deps.context();
    joined = ctx.orgs.find((o) => o.slug === org.slug);
    project = joined ? projectNamed(joined, deps.projectName) : undefined;
  }
  if (!ctx.onboarding?.completed) {
    // Joining is all of onboarding for someone invited: finish it and land in the project, not on a
    // Welcome screen whose one button continues into it.
    await deps.updateOnboarding({ step: DONE_STEP, completed: true, answers: project ? { org_slug: org.slug, project_slug: project.slug } : { org_slug: org.slug } });
  }
  if (!joined) return "/";
  return project ? projectHref(project.slug, homeView(ctx)) : invitedLanding(ctx, joined);
}

const GRANT_RETRIES = 8;
const GRANT_RETRY_MS = 250;

const HOUR_MS = 60 * 60 * 1000;

/** "Expires in 7 days" (to the nearest day), "Expires in 3 hours" (whole hours), "Expires within the hour". */
export function expiresIn(expiresAt: string, now = Date.now()): string {
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left < HOUR_MS) return "Expires within the hour";
  const hours = Math.floor(left / HOUR_MS);
  if (hours < 24) return `Expires in ${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(left / (24 * HOUR_MS));
  return `Expires in ${days} day${days === 1 ? "" : "s"}`;
}
