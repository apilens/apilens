// Browser side of signing in from an invitation: `POST /api/auth/invitations/{token}/join` creates the
// account of a new invitee whose link is fresh, or emails a code to the invited address;
// `…/verify` takes that code. The browser never learns the full address, only the masked one.
// Client-safe: no server imports.
import { type EmailVerifyResult, postVerify } from "./email-verify";
import { type InviteProblem, invitePath, inviteProblem, isGone } from "./invitations";

export type InviteJoinResult =
  /** Signed in and joined: go to `next`. */
  | { kind: "joined"; next: string }
  /** A code is in the invited inbox; another may be asked for after `retryAfter` seconds. */
  | { kind: "code_sent"; retryAfter: number }
  /** Too many requests: nothing was sent. */
  | { kind: "rate_limited"; retryAfter: number }
  /** The invitation, or how its invitee signs in, changed since the page loaded: load it again. */
  | { kind: "stale" }
  | { kind: "error" };

const base = (token: string) => `/api/auth/invitations/${encodeURIComponent(token)}`;
const STALE_CODES = new Set(["sso_required", "account_exists"]);
const STALE_PROBLEMS: readonly InviteProblem[] = ["invalid_token", "invite_malformed"];

/** Joins with the names given (only used when an account is created). Never throws. */
export async function joinInvite(token: string, names: { first: string; last: string }, fetcher: typeof fetch = fetch): Promise<InviteJoinResult> {
  try {
    const res = await fetcher(`${base(token)}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ first_name: names.first.trim() || undefined, last_name: names.last.trim() || undefined }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; next?: string; code?: string; code_sent?: boolean; retry_after?: number } | null;
    const retryAfter = body?.retry_after ?? 0;
    if (res.ok && body?.ok) {
      if (body.code_sent) return { kind: "code_sent", retryAfter };
      return { kind: "joined", next: body.next ?? invitePath(token) };
    }
    // A code went out moments ago and still works.
    if (body?.code === "resend_cooldown") return { kind: "code_sent", retryAfter };
    if (body?.code === "rate_limited") return { kind: "rate_limited", retryAfter };
    const problem = inviteProblem(body?.code);
    if (isGone(problem) || STALE_PROBLEMS.includes(problem) || STALE_CODES.has(body?.code ?? "")) return { kind: "stale" };
  } catch {
    // Offline, or no answer.
  }
  return { kind: "error" };
}

/** Checks the code emailed to the invited address; signing in with it joins. Never throws. */
export function verifyInviteCode(token: string, code: string, remember: boolean, fetcher: typeof fetch = fetch): Promise<EmailVerifyResult> {
  return postVerify(`${base(token)}/verify`, { code, remember }, invitePath(token), fetcher);
}
