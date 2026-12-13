// Pending invitations (#346): the resend cooldown, expiry and the sentences
// `/org/<org>/team` shows. The rules mirror internal/controlplane/orgs/invitations.go
// (an invitation is emailed at most once every 5 minutes, counted from `resent_at`, else
// `created_at`) so the Resend button counts down instead of failing; the server stays the
// authority and answers `rate_limited` with `retry_after`. Pure; safe in Client Components and
// Server Actions alike.
//
// Also the invitation landing (`/invite/{token}`, #337): who signs in where, what accepting does
// and how an invited user's Welcome screen starts from the saved organization.
import type { ContextOrg, ContextProject, Invitation, InvitationAccepted, InvitationGone, InvitationPreview, UpdateOnboardingRequest, UserContext } from "./identity";
import { LINKS } from "./links";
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

// --- Invitation states (Figma I1–I16, task 32) ---

/** One status row of the invitation card, under the organization. */
export interface InviteRowView {
  icon: "done" | "warn" | "clock" | "mail";
  title: string;
  hint: string;
  tone?: "ok" | "warn";
}

/** A screen of the invitation page other than the invitation itself. */
export interface InviteStateView {
  title: string;
  lead: string;
  /** The card with the organization on top, then `rows`; none when unset. */
  org?: { name: string; slug: string };
  rows?: InviteRowView[];
  /** The full-width button; `secondary` draws it outlined (a mail link, not the way on). */
  primary?: { label: string; href: string; icon?: "next" | "mail" | "redo"; secondary?: boolean };
  quiet?: { lead: string; label: string; href: string };
}

const SHORT_DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", timeZone: "UTC" };

/** "9 Dec": the day of `iso` (UTC, so server and browser agree); "" for a bad date. */
export function shortDay(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : new Intl.DateTimeFormat("en-GB", SHORT_DAY).format(at);
}

const MINUTE_MS = 60_000;

/** "just now", "2 minutes ago", "3 hours ago", "yesterday", "on 9 Dec". */
export function ago(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "a while ago";
  const ms = Math.max(0, now - at);
  if (ms < MINUTE_MS) return "just now";
  if (ms < HOUR_MS) {
    const m = Math.floor(ms / MINUTE_MS);
    return `${m} minute${m === 1 ? "" : "s"} ago`;
  }
  if (ms < 24 * HOUR_MS) {
    const h = Math.floor(ms / HOUR_MS);
    return `${h} hour${h === 1 ? "" : "s"} ago`;
  }
  if (ms < 48 * HOUR_MS) return "yesterday";
  return `on ${shortDay(iso)}`;
}

/** "Joined just now", "Joined today" (same UTC day), else "Joined on 9 Dec". */
export function joinedWhen(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "Joined";
  if (now - at < MINUTE_MS) return "Joined just now";
  return shortDay(iso) === shortDay(new Date(now).toISOString()) ? "Joined today" : `Joined on ${shortDay(iso)}`;
}

/** The first name of a display name ("Amit Shah" → "Amit"); an email address stays whole. */
export function firstName(name: string): string {
  const n = name.trim();
  return n.includes("@") ? n : (n.split(/\s+/)[0] ?? "");
}

function article(label: string): string {
  return /^[aeiou]/i.test(label) ? "an" : "a";
}

function cap(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

/** "Member · payments-api Editor": the org role, then each project role. */
function rolesLine(role: string, projects: { name: string; role: string }[] = []): string {
  return [cap(role), ...projects.map((p) => `${p.name} ${cap(p.role)}`)].join(" · ");
}

/** Where a signed-in visitor goes from a dead link: their organizations. */
const HOME = "/";
const ORGANIZATIONS = { lead: "Signed in?", label: "Go to your organizations", href: HOME };

/**
 * What the page shows for an invitation link that no longer works (I8–I13), from identity's code
 * and its `invitation` member (null when the problem carried none).
 */
export function inviteGoneView(
  code: InviteGoneCode,
  gone: InvitationGone | null,
  opts: { token: string; signedIn: boolean; now?: number },
): InviteStateView {
  const now = opts.now ?? Date.now();
  const orgName = gone?.org_name || "The organization";
  const org = gone ? { name: gone.org_name, slug: gone.org_slug } : undefined;
  const inviter = gone?.inviter_name.trim() ?? "";
  const mail = gone?.inviter_email ? `mailto:${gone.inviter_email}` : "";
  const signIn = { lead: "Joined with it?", label: "Sign in", href: `/sign-in?${new URLSearchParams({ next: invitePath(opts.token) })}` };
  switch (code) {
    case "invite_accepted":
      if (gone?.accepted_by_you) {
        return {
          title: `You’re in ${orgName}`,
          lead: `You joined ${ago(gone.at, now)} with this invitation.`,
          org,
          rows: [{ icon: "done", title: rolesLine(gone.role ?? "member", gone.projects), hint: joinedWhen(gone.at, now), tone: "ok" }],
          primary: { label: `Open ${orgName}`, href: `/org/${encodeURIComponent(gone.org_slug)}`, icon: "next" },
        };
      }
      return {
        title: "This invitation was already used",
        lead: `It was accepted ${gone ? ago(gone.at, now) : "already"}. Each invitation works once; if it wasn’t you, ask ${inviter || `an admin of ${orgName}`} for a new one.`,
        quiet: opts.signedIn ? ORGANIZATIONS : signIn,
      };
    case "invite_revoked":
      return {
        title: "This invitation was withdrawn",
        lead: `An admin of ${orgName} cancelled it. If that’s unexpected, ask them for a new one.`,
        quiet: opts.signedIn ? ORGANIZATIONS : undefined,
      };
    case "invite_replaced": {
      const sent = gone ? ` on ${shortDay(gone.at)}` : "";
      return {
        title: "There’s a newer invitation",
        lead: `${inviter ? `${inviter} sent you` : "You were sent"} a fresh link${sent}. Use the newest email from APILens.`,
        org,
        rows: gone
          ? [{ icon: "mail", title: gone.email_masked, hint: gone.expires_at ? expiresIn(gone.expires_at, now) : "Sent again" }]
          : undefined,
        quiet: mail ? { lead: "Can’t find it?", label: `Ask ${firstName(inviter) || "them"} to resend`, href: mail } : undefined,
      };
    }
    case "org_deleted":
      return {
        title: `${orgName} no longer exists`,
        lead: "The organization was deleted, so its invitations stopped working.",
        primary: { label: "Create your own organization", href: opts.signedIn ? "/onboarding/welcome" : "/sign-up" },
        quiet: opts.signedIn
          ? { lead: "Already have one?", label: "Go to your organizations", href: HOME }
          : { lead: "Already have one?", label: "Sign in", href: "/sign-in" },
      };
    case "invite_expired":
      return {
        title: "This invitation expired",
        lead: `It was valid for 7 days. Ask ${inviter || `an admin of ${orgName}`} to send a new one.`,
        org,
        rows: gone
          ? [{ icon: "clock", title: `Expired ${shortDay(gone.at)}`, hint: inviter ? `Sent by ${inviter}` : "Ask for a new one", tone: "warn" }]
          : undefined,
        primary: mail ? { label: `Email ${inviter || gone?.inviter_email}`, href: mail, icon: "mail", secondary: true } : undefined,
        quiet: opts.signedIn ? ORGANIZATIONS : undefined,
      };
  }
}

/** What the page shows for an unusable link that says nothing more (I13, unknown, I15). */
export function inviteBrokenView(problem: "invite_malformed" | "invalid_token" | "error"): InviteStateView {
  switch (problem) {
    case "invite_malformed":
      return {
        title: "This link is incomplete",
        lead: "Part of it got lost on the way. Open the invitation email again and click the button, or copy the whole link.",
        quiet: { lead: "Still stuck?", label: "Ask for a new invitation", href: LINKS.help },
      };
    case "invalid_token":
      return {
        title: "Invitation not found",
        lead: "This invitation link isn’t valid. Check that you opened the whole link from the email, or ask for a new invitation.",
        quiet: { lead: "Already a member?", label: "Sign in", href: "/sign-in" },
      };
    case "error":
      return {
        title: "We couldn’t open this invitation",
        lead: "Something went wrong on our side. Your invitation is safe; try again in a moment.",
      };
  }
}

/**
 * What accepting answered that needs saying before going on (I7, I16), or null when it just
 * joined: already a member (the role stays), or project roles skipped because the project is full.
 */
export function acceptOutcomeView(accepted: InvitationAccepted, now = Date.now()): InviteStateView | null {
  const org = accepted.org;
  const skipped = accepted.skipped_projects ?? [];
  const open = { label: `Open ${org.name}`, href: "", icon: "next" as const };
  const role = cap(org.role);
  if (skipped.length > 0) {
    const names = skipped.map((p) => p.name);
    const which = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    const limit = skipped[0].limit;
    const full = names.length === 1 && limit ? `already has ${limit} members` : names.length === 1 ? "is full" : "are full";
    return {
      title: `You’re in ${org.name}`,
      lead: `${which} ${full}, so you weren’t added to ${names.length === 1 ? "it" : "them"}. Ask ${article(org.name)} ${org.name} admin to make room or give you access.`,
      org: { name: org.name, slug: org.slug },
      rows: [
        accepted.already_member
          ? { icon: "done", title: `${role} since ${shortDay(accepted.member_since ?? "")}`, hint: `Your role in ${org.name}`, tone: "ok" }
          : { icon: "done", title: `${role} of ${org.name}`, hint: joinedWhen(accepted.member_since ?? new Date(now).toISOString(), now), tone: "ok" },
        ...skipped.map((p): InviteRowView => ({ icon: "warn", title: `${p.name} · not added`, hint: "Project member limit reached", tone: "warn" })),
      ],
      primary: open,
    };
  }
  if (accepted.already_member) {
    const invited = accepted.invited_role ? cap(accepted.invited_role) : "";
    return {
      title: `You’re already in ${org.name}`,
      lead:
        invited && invited !== role
          ? `Your role stays ${role}. This invitation would have made you ${article(invited)} ${invited}, so nothing changed.`
          : `Your role stays ${role}, so nothing changed.`,
      org: { name: org.name, slug: org.slug },
      rows: [{ icon: "done", title: `${role} since ${shortDay(accepted.member_since ?? "")}`, hint: `Your role in ${org.name}`, tone: "ok" }],
      primary: open,
    };
  }
  return null;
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
  return (await acceptInvitationOutcome(deps)).next;
}

/** {@link acceptInvitation}, also giving identity's answer, for the page to explain (I7, I16). */
export async function acceptInvitationOutcome(deps: AcceptDeps): Promise<{ next: string; accepted: InvitationAccepted }> {
  const accepted = await deps.accept();
  return { next: await landAfterAccept(deps, accepted), accepted };
}

async function landAfterAccept(deps: AcceptDeps, { org }: InvitationAccepted): Promise<string> {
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
