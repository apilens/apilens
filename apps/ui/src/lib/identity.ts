// Server-only typed client for the APILens backend: the `identity` role (sign-in, sessions,
// 2FA, passkeys, invitations) and the `api` role (users/me, orgs, projects, API keys, ingest
// status). Both are served under `APILENS_API_URL` at `/api/v1`.
//
// Tokens never reach the browser: Route Handlers and Server Components call these functions and
// keep the session in the encrypted cookie. Importing this module from a Client Component is a
// build error (`server-only`).
//
// Errors: every non-2xx answer is an RFC 9457 problem (`application/problem+json`, Huma's
// `ErrorModel` in api/openapi/apilens.v1.json) extended with a stable `code` and, when the caller
// must wait, `retry_after`. They surface as {@link ApiError}; branch on `code`, never on `message`.
//
// Types: the committed spec (api/openapi/apilens.v1.json) does not describe the identity and
// org operations yet (#247). Until it does, the shapes below are hand-written from the M2 issue
// contracts and named after the spec's conventions (snake_case JSON). `identity.test.ts` checks
// them against the spec wherever the spec already has the path, so drift fails the tests.
import "server-only";
import { env } from "./env";
import type { RepositoryConnectionState } from "./github-connection";
import type { ReleaseSuspects, Suspect } from "./suspects";

// ---------------------------------------------------------------------------------------------
// Errors

/** RFC 9457 problem body as Huma emits it (`ErrorModel`), plus the APILens extensions. */
export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  errors?: { location?: string; message?: string; value?: unknown }[] | null;
  /** Stable machine-readable error code (identity error catalogue, #244). */
  code?: string;
  /** Seconds to wait before retrying (rate limits, resend cooldowns). */
  retry_after?: number;
  /** `sso_required` only: where the organization's single sign-on starts. */
  start_url?: string;
  /** `passkey_account_mismatch` (and `sso_required` from a passkey): the passkey's account. */
  email?: string;
  /** `passkey_account_mismatch` only: finishes the sign-in at `POST /auth/passkeys/login/confirm`. */
  pending_token?: string;
  /** `slug_taken` only: up to three free alternative slugs. */
  suggestions?: string[];
  /** `invalid_code` from email sign-in only: wrong guesses the code still tolerates (counted by identity). */
  attempts_left?: number;
  /** An invitation link that no longer works: what happened to it (task 31). */
  invitation?: InvitationGone;
}

/**
 * What happened to an invitation link that no longer works (`invite_accepted`, `invite_revoked`,
 * `invite_replaced`, `org_deleted`, `invite_expired`).
 */
export interface InvitationGone {
  org_name: string;
  org_slug: string;
  inviter_name: string;
  email_masked: string;
  /** When it was accepted, revoked or replaced, the organization deleted, or the link expired. */
  at: string;
  /** `invite_accepted`: the signed-in user accepted it and is still a member. */
  accepted_by_you?: boolean;
  /** `accepted_by_you`: their role in the organization now. */
  role?: OrgRole;
  /** `accepted_by_you`: the project roles the invitation carried. */
  projects?: { name: string; role: ProjectRole }[];
  /** `invite_replaced`: when the newer link expires. */
  expires_at?: string;
  /** `invite_expired`, `invite_replaced`: where to ask for a new one. */
  inviter_email?: string;
}

/**
 * Codes the client itself assigns when the server gave none: transport failures (`status` 0)
 * and problems without a `code` extension (mapped from the HTTP status).
 */
export const CLIENT_ERROR_CODES = {
  network: "network_error",
  timeout: "timeout",
  badRequest: "bad_request",
  unauthorized: "unauthorized",
  forbidden: "forbidden",
  notFound: "not_found",
  conflict: "conflict",
  validation: "validation_failed",
  rateLimited: "rate_limited",
  server: "server_error",
  unavailable: "unavailable",
  unknown: "unknown_error",
} as const;

/** A failed backend call. `status` is 0 when no HTTP response arrived. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds to wait before retrying, from `Retry-After` or the problem's `retry_after`. */
  readonly retryAfter: number | null;
  /** The `X-Request-Id` of the failed call, for logs and support. */
  readonly requestId: string | null;
  readonly problem: Problem | null;

  constructor(init: {
    status: number;
    code: string;
    message?: string;
    retryAfter?: number | null;
    requestId?: string | null;
    problem?: Problem | null;
    cause?: unknown;
  }) {
    super(init.message ?? init.code, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.retryAfter = init.retryAfter ?? null;
    this.requestId = init.requestId ?? null;
    this.problem = init.problem ?? null;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/** Fallback `code` for a problem without one, from its HTTP status. */
export function codeForStatus(status: number): string {
  switch (status) {
    case 400:
      return CLIENT_ERROR_CODES.badRequest;
    case 401:
      return CLIENT_ERROR_CODES.unauthorized;
    case 403:
      return CLIENT_ERROR_CODES.forbidden;
    case 404:
      return CLIENT_ERROR_CODES.notFound;
    case 409:
      return CLIENT_ERROR_CODES.conflict;
    case 422:
      return CLIENT_ERROR_CODES.validation;
    case 429:
      return CLIENT_ERROR_CODES.rateLimited;
    case 502:
    case 503:
    case 504:
      return CLIENT_ERROR_CODES.unavailable;
    default:
      return status >= 500 ? CLIENT_ERROR_CODES.server : CLIENT_ERROR_CODES.unknown;
  }
}

/**
 * Parses a `Retry-After` header (delta-seconds or HTTP-date) into whole seconds from `now`.
 * Returns null when absent or unparseable; never negative.
 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (value == null) return null;
  const raw = value.trim();
  if (raw === "") return null;
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  // HTTP-date always names the weekday/month; this also stops Date.parse reading "-5" as a year.
  if (!/[a-z]/i.test(raw)) return null;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asProblem(body: unknown): Problem | null {
  if (!isRecord(body)) return null;
  const p: Problem = {};
  for (const key of ["type", "title", "detail", "instance", "code", "start_url", "email", "pending_token"] as const) {
    if (typeof body[key] === "string") p[key] = body[key] as string;
  }
  if (typeof body.status === "number") p.status = body.status;
  if (typeof body.retry_after === "number" && Number.isFinite(body.retry_after)) {
    p.retry_after = Math.max(0, Math.ceil(body.retry_after));
  }
  if (typeof body.attempts_left === "number" && Number.isFinite(body.attempts_left)) {
    p.attempts_left = Math.max(0, Math.floor(body.attempts_left));
  }
  if (Array.isArray(body.errors)) p.errors = body.errors.filter(isRecord) as Problem["errors"];
  if (Array.isArray(body.suggestions)) p.suggestions = body.suggestions.filter((s): s is string => typeof s === "string");
  const inv = body.invitation;
  if (isRecord(inv) && typeof inv.org_name === "string" && typeof inv.at === "string") {
    p.invitation = {
      org_name: inv.org_name,
      org_slug: typeof inv.org_slug === "string" ? inv.org_slug : "",
      inviter_name: typeof inv.inviter_name === "string" ? inv.inviter_name : "",
      email_masked: typeof inv.email_masked === "string" ? inv.email_masked : "",
      at: inv.at,
    };
    if (inv.accepted_by_you === true) p.invitation.accepted_by_you = true;
    if (typeof inv.role === "string") p.invitation.role = inv.role as OrgRole;
    if (typeof inv.expires_at === "string") p.invitation.expires_at = inv.expires_at;
    if (typeof inv.inviter_email === "string") p.invitation.inviter_email = inv.inviter_email;
    if (Array.isArray(inv.projects)) {
      p.invitation.projects = inv.projects
        .filter(isRecord)
        .filter((x) => typeof x.name === "string" && typeof x.role === "string")
        .map((x) => ({ name: x.name as string, role: x.role as ProjectRole }));
    }
  }
  return p;
}

/**
 * Turns a non-2xx response into an {@link ApiError}. Never throws. `sentRequestId` is used when
 * the response does not echo `X-Request-Id`.
 */
export async function errorFromResponse(
  res: Response,
  sentRequestId: string | null = null,
  now = Date.now(),
): Promise<ApiError> {
  const requestId = res.headers.get("x-request-id") ?? sentRequestId;
  let problem: Problem | null = null;
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    try {
      problem = asProblem(await res.json());
    } catch {
      problem = null;
    }
  }
  const code = problem?.code?.trim() || codeForStatus(res.status);
  const retryAfter = parseRetryAfter(res.headers.get("retry-after"), now) ?? problem?.retry_after ?? null;
  const message = problem?.detail || problem?.title || `HTTP ${res.status}`;
  return new ApiError({ status: res.status, code, message, retryAfter, requestId, problem });
}

// ---------------------------------------------------------------------------------------------
// Transport

/** Per-call context forwarded to the backend. */
export interface CallOptions {
  /** User access token (RS256 JWT) for authenticated operations. */
  accessToken?: string;
  /** Propagated as `X-Request-Id`; a fresh UUID is generated when omitted. */
  requestId?: string;
  /** Original client address chain, forwarded as `X-Forwarded-For` (rate limits, audit). */
  forwardedFor?: string;
  /** Original browser user agent, forwarded as `User-Agent` (session device labels). */
  userAgent?: string;
  signal?: AbortSignal;
}

/** Picks the forwardable context out of an incoming request's headers. */
export function contextFromHeaders(headers: Headers): Omit<CallOptions, "accessToken" | "signal"> {
  const ctx: Omit<CallOptions, "accessToken" | "signal"> = {};
  const requestId = headers.get("x-request-id");
  if (requestId) ctx.requestId = requestId;
  const forwardedFor = headers.get("x-forwarded-for") ?? headers.get("x-real-ip");
  if (forwardedFor) ctx.forwardedFor = forwardedFor;
  const userAgent = headers.get("user-agent");
  if (userAgent) ctx.userAgent = userAgent;
  return ctx;
}

export interface ClientConfig {
  /** Backend base URL without `/api/v1` and without a trailing slash. */
  baseUrl: string;
  fetch?: typeof fetch;
  /** Per-call timeout in milliseconds (default 10 s). */
  timeoutMs?: number;
}

const API_PREFIX = "/api/v1";
const DEFAULT_TIMEOUT_MS = 10_000;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Query = Record<string, string | number | boolean | readonly string[] | undefined>;

/** Encodes one path segment (slugs, tokens, ids). */
const seg = (value: string) => encodeURIComponent(value);

function buildUrl(baseUrl: string, path: string, query?: Query): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}${API_PREFIX}${path}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      // A list repeats its parameter (`filter=a&filter=b`, #1052).
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else url.searchParams.set(k, String(v));
    }
  }
  return url.href;
}

function makeRequest(config: ClientConfig) {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async function request<T>(
    method: Method,
    path: string,
    opts: CallOptions & { body?: unknown; query?: Query; location?: boolean } = {},
  ): Promise<T> {
    const requestId = opts.requestId ?? crypto.randomUUID();
    const headers = new Headers({
      Accept: "application/json, application/problem+json",
      "X-Request-Id": requestId,
    });
    if (opts.body !== undefined) headers.set("Content-Type", "application/json");
    if (opts.accessToken) headers.set("Authorization", `Bearer ${opts.accessToken}`);
    if (opts.forwardedFor) headers.set("X-Forwarded-For", opts.forwardedFor);
    if (opts.userAgent) headers.set("User-Agent", opts.userAgent);

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await doFetch(buildUrl(config.baseUrl, path, opts.query), {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        cache: "no-store",
        redirect: "manual",
        signal,
      });
    } catch (err) {
      const timedOut = timeout.aborted && !opts.signal?.aborted;
      throw new ApiError({
        status: 0,
        code: timedOut ? CLIENT_ERROR_CODES.timeout : CLIENT_ERROR_CODES.network,
        message: timedOut
          ? `${method} ${path} timed out after ${timeoutMs} ms`
          : `${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
        requestId,
        cause: err,
      });
    }

    // A browser-navigation endpoint called from the server: the answer is where it redirects.
    if (opts.location && res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location) return location as T;
    }
    if (!res.ok) throw await errorFromResponse(res, requestId);
    if (res.status === 204 || res.status === 205) return undefined as T;
    const text = await res.text();
    if (text === "") return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new ApiError({
        status: res.status,
        code: CLIENT_ERROR_CODES.unknown,
        message: `${method} ${path} returned a non-JSON body`,
        requestId: res.headers.get("x-request-id") ?? requestId,
        cause: err,
      });
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Shapes (snake_case, as on the wire)

/** `GET /auth/providers` (#256): which sign-in methods this deployment offers. */
export interface AuthProviders {
  email: boolean;
  passkeys: boolean;
  sso: boolean;
  google: boolean;
}

/** `GET /auth/sso/lookup` (#299): whether the email's domain signs in through an organization's SSO. */
export interface SSOLookup {
  sso: boolean;
  /** The organization requires SSO: skip the email code and send the browser to `start_url`. */
  enforced: boolean;
  org_name?: string;
  /** Identity's `GET /auth/sso/{org}/start` (absolute); takes `next`, `remember` and `login_hint`. */
  start_url?: string;
}

export type EmailIntent = "signin" | "signup";

export interface EmailStartRequest {
  email: string;
  intent: EmailIntent;
  next?: string;
  remember?: boolean;
  /** Sign up only: applied to the user when the code creates the account. */
  first_name?: string;
  last_name?: string;
}

/** Always returned by `POST /auth/email/start` (#250), whether or not the account exists. */
export interface EmailStartResponse {
  sent: boolean;
  /** Seconds before another code may be requested. */
  retry_after: number;
}

export type AuthMethod = "email" | "google" | "github" | "passkey" | "totp" | "backup_code" | "sso";

export type HomeScreen = "endpoints" | "requests" | "exceptions";

/** `GET /users/me` (#245). */
export interface User {
  id: string;
  email: string;
  email_verified: boolean;
  name: string | null;
  avatar_url: string | null;
  preferences: {
    home?: HomeScreen;
    last_project_slug?: string;
    security_emails?: boolean;
    /** The "someone you invited joined" email; absent means on. */
    team_emails?: boolean;
    /** IANA zone the dashboard shows times in; absent means UTC (#1046). */
    timezone?: string;
  } & Record<string, unknown>;
  onboarding: OnboardingState;
  created_at: string;
  /** Authentication methods of the current session. */
  amr?: AuthMethod[];
}

/** `PATCH /users/me` (#245): omitted fields are left unchanged. */
export interface UpdateMeRequest {
  /** Trimmed by the server; at most 120 characters. */
  name?: string;
  /** An http(s) image URL, or empty to clear it. */
  avatar_url?: string;
  preferences?: Partial<User["preferences"]>;
}

/** `POST /users/me/email/change` (#274): the code went to `pending_email`. */
export interface EmailChangeStarted {
  pending_email: string;
  expires_at: string;
}

/** `DELETE /users/me` (#245): the account is removed for good after `delete_after`. */
export interface AccountDeleted {
  delete_after: string;
}

export interface OnboardingState {
  step: string | null;
  completed: boolean;
  answers?: Record<string, unknown>;
}

/** Answers given during onboarding (`OnboardingAnswers` in the spec); unset ones are omitted. */
export interface OnboardingAnswers {
  org_slug?: string;
  project_slug?: string;
}

/** `PATCH /users/me/onboarding` (#327): omitted fields stay unchanged; answers merge key by key. */
export interface UpdateOnboardingRequest {
  step?: string;
  answers?: OnboardingAnswers;
  completed?: boolean;
}

/** `PATCH /users/me/onboarding` answer (`Onboarding` in the spec). */
export interface Onboarding {
  step: string | null;
  completed: boolean;
  completed_at: string | null;
  answers: OnboardingAnswers;
}

/** Shared by every sign-in method and by refresh (#238). */
export interface SessionBundle {
  access_token: string;
  refresh_token: string;
  /** Access token lifetime in seconds. */
  expires_in: number;
  user: User;
  /** Post-sign-in destination stored with the email token / OAuth state, when any. */
  next?: string | null;
  /** The remember choice, echoed by OAuth and SSO handoffs. */
  remember?: boolean;
}

/** Second factor required (#251, #269): exchange `pre_auth_token` at `POST /auth/2fa/exchange`. */
export interface TwoFactorRequired {
  status: "2fa_required";
  pre_auth_token: string;
  next?: string | null;
  remember?: boolean;
}

/** Result of a first-factor sign-in (email code, magic link, OAuth/SSO handoff). */
export type SignInResult = SessionBundle | TwoFactorRequired;

export function isTwoFactorRequired(result: SignInResult): result is TwoFactorRequired {
  return (result as TwoFactorRequired).status === "2fa_required";
}

export type TwoFactorExchangeRequest = (
  | { pre_auth_token: string; code: string }
  | { pre_auth_token: string; backup_code: string }
) & {
  /** Skip the second factor on this browser for 30 days (T12). */
  trust_browser?: boolean;
};

/** `POST /auth/2fa/exchange`: the session bundle, plus what is left after spending a backup code. */
export interface TwoFactorExchangeResult extends SessionBundle {
  /** Only after a backup code: unused backup codes left (0 after the last one). */
  backup_codes_remaining?: number;
  /** Only with `trust_browser`: lets this browser skip the second factor (`POST /auth/2fa/trusted`). */
  trusted_browser_token?: string;
  /** When `trusted_browser_token` stops working (RFC 3339). */
  trusted_browser_expires_at?: string;
}

/** `POST /auth/2fa/pending`: whether a pending second-factor sign-in can still finish. */
export interface TwoFactorPending {
  status: "active" | "expired";
  /** Only when active: seconds until it expires. */
  expires_in?: number;
  /** Only when active: second factors identity still accepts. */
  attempts_left?: number;
  /** Only when active: whether "trust this browser" may be offered (policy can require 2FA every time). */
  trust_allowed?: boolean;
  /** Only when active: an account recovery the user already asked for (R5). */
  recovery?: { status: "pending" | "ready"; ready_at: string };
}

/** `POST /auth/2fa/enable`: a pending TOTP secret, confirmed by `POST /auth/2fa/verify`. */
export interface TwoFactorEnrollment {
  /** Base32, for typing into an authenticator app. */
  secret: string;
  /** `otpauth://totp/...` key URI, for a QR code. */
  otpauth_uri: string;
  /** Names this pending secret; sent back with verify so a setup restarted elsewhere answers `pending_replaced`. */
  pending_id?: string;
}

/** `GET /auth/2fa/status`. */
export interface TwoFactorStatus {
  enabled: boolean;
  confirmed_at: string | null;
  backup_codes_remaining: number;
}

/** `POST /auth/2fa/verify` and `/auth/2fa/backup-codes/regenerate`: shown once. */
export interface BackupCodes {
  backup_codes: string[];
}

/** `POST /auth/2fa/disable` and `/auth/2fa/backup-codes/regenerate`: exactly one of an authenticator code or a backup code. */
export type TwoFactorDisableRequest = { code: string } | { backup_code: string };

/** `POST /auth/passkeys/login/options` (#264). `options` is WebAuthn `PublicKeyCredentialRequestOptions` JSON. */
export interface PasskeyLoginOptions {
  challenge_id: string;
  options: { publicKey: Record<string, unknown> } & Record<string, unknown>;
}

export interface PasskeyLoginVerifyRequest {
  challenge_id: string;
  /** The browser's `PublicKeyCredential` serialised with `toJSON()` (`PasskeyLoginVerifyBody.response`). */
  response: Record<string, unknown>;
  remember?: boolean;
  /** From the two-factor step: the pending sign-in the passkey replaces, deleted once it signs in. */
  pre_auth_token?: string;
  /** The address typed on the sign-in page: another account's passkey answers `passkey_account_mismatch`. */
  email?: string;
}

/** How a signed-in user can confirm who they are again (#797), strongest first. */
export type ReauthMethod = "passkey" | "totp" | "email" | "sso";

/** `POST /auth/reauth/options` (#797). */
export interface ReauthOptions {
  methods: ReauthMethod[];
  /** Present when `passkey` is a method: `options` feeds `navigator.credentials.get()`. */
  passkey?: { challenge_id: string; options: { publicKey: Record<string, unknown> } & Record<string, unknown> };
  /** Present when `sso` is the only method: re-authenticate at the identity provider. */
  sso_url?: string;
  email_code_sent: boolean;
  /** With `send_email_code`: seconds before another code can be requested. */
  retry_after?: number;
}

export type ReauthVerifyRequest =
  | { method: "totp" | "email"; code: string }
  | { method: "passkey"; challenge_id: string; response: Record<string, unknown> };

/** `POST /auth/reauth/verify` (#797): a new access token whose `auth_time` is now. */
export interface ReauthVerified {
  access_token: string;
  expires_in: number;
  auth_time: string;
}

/** `POST /auth/passkeys/register/options` (#263). `options` is WebAuthn `PublicKeyCredentialCreationOptions` JSON. */
export interface PasskeyRegisterOptions {
  challenge_id: string;
  options: { publicKey: Record<string, unknown> } & Record<string, unknown>;
}

export interface PasskeyRegisterVerifyRequest {
  challenge_id: string;
  /** The browser's `PublicKeyCredential` from `navigator.credentials.create()`, serialised with `toJSON()`. */
  response: Record<string, unknown>;
  /** Label shown in Security settings (at most 64 characters); identity picks one when omitted. */
  name?: string;
}

/** One of the signed-in user's passkeys (`Passkey` in the spec, #265). */
export interface Passkey {
  id: string;
  name: string;
  /** Authenticator model; all zeros when the authenticator did not say. */
  aaguid: string;
  /** Vendor or product of the AAGUID ("iCloud Keychain", "YubiKey 5"), or empty when unknown. */
  authenticator: string;
  transports: string[] | null;
  /** Whether the passkey can be synced across devices. */
  backup_eligible: boolean;
  /** Whether the passkey is currently synced. */
  backup_state: boolean;
  created_at: string;
  last_used_at: string | null;
}

/** `GET /auth/oidc/requests/{id}` (#301): a client of the built-in OpenID provider asks for a sign-in. */
export interface OidcRequest {
  id: string;
  client_id: string;
  client_name: string;
  scopes: string[];
  /** With "none" no sign-in may be shown. */
  prompt: string[];
  max_age?: number;
  login_hint?: string;
  expires_at: string;
  /** Identity's callback; append `error=login_required` to end the request unsigned. */
  callback_url: string;
}

/** `POST /auth/recovery/confirm`: the new session, and where to land now that 2FA is off. */
export interface RecoveryConfirmed extends SessionBundle {
  /** `two_factor_setup`: offer to set two-factor up again (R9). Absent from an older identity. */
  landing?: string;
}

/** `GET /auth/recovery/status` (#270): where a lost-device recovery request stands. */
export interface RecoveryStatus {
  /** `cancelled` also covers a request replaced by a newer one. */
  status: "pending" | "ready" | "confirmed" | "cancelled";
  requested_at: string;
  /** When the cooling-off period ends and the request can be confirmed. */
  ready_at: string;
}

export type OrgRole = "owner" | "admin" | "member" | "viewer";

export interface OrgRef {
  name: string;
  slug: string;
}

/** Public `GET /auth/email-unsubscribe/{token}`: what an alert email's unsubscribe link is for. */
export interface EmailSubscription {
  /** The address, most of its local part hidden (n***@example.com). */
  address_masked: string;
  /** The notification channel the address is on. */
  channel: string;
  project: string;
  unsubscribed: boolean;
  unsubscribed_at?: string;
}

/** Public `GET /auth/invitations/{token}` (#282). */
export interface InvitationPreview {
  org: OrgRef;
  inviter_name: string | null;
  email_masked: string;
  role: OrgRole;
  expires_at: string;
  /** The project roles the invitee gets on accepting, by project name (#809); empty when none. */
  projects?: { name: string; role: ProjectRole }[] | null;
  /**
   * With a session: `invitee` when its verified email is the invited address, `unverified` when it
   * is but isn't verified yet, `other` for another address. Absent when signed out.
   */
  viewer?: "invitee" | "unverified" | "other";
  /** Signed out only: what the invitee has to do to sign in. */
  sign_in?: InviteSignIn;
  /** With `sign_in: "sso"`: where that single sign-on starts. */
  sso_start_url?: string;
}

/**
 * How a signed-out invitee signs in: `join` just their name (new, link emailed in the last 15
 * minutes), `code` a name and an emailed code, `existing` a code to their account, `restore` the
 * same for an account scheduled for deletion, `sso` their organization's single sign-on.
 */
export type InviteSignIn = "join" | "code" | "existing" | "restore" | "sso";

/** `POST /auth/invitations/{token}/join`: a session, or the wait after emailing a code. */
export interface InvitationJoined {
  session?: SignInResult;
  retry_after?: number;
}

/** `POST /auth/invitations/{token}/accept` (#282). */
export interface InvitationAccepted {
  /** The organization, with the user's role in it. */
  org: Org;
  /** False when the invitation was already accepted or the user already belonged to the org. */
  joined: boolean;
  /** The user belonged to the org before accepting, so they kept `org.role` (task 31). */
  already_member?: boolean;
  /** The role the invitation would have given. */
  invited_role?: OrgRole;
  /** When the user joined the organization. */
  member_since?: string;
  /** The project roles this accept granted. */
  projects?: { name: string; slug: string; role: ProjectRole }[];
  /** Project roles it could not grant; the user still joined the organization. */
  skipped_projects?: { name: string; slug: string; role: ProjectRole; reason: "member_limit"; limit?: number }[];
}

export interface ContextProject {
  id: string;
  slug: string;
  name: string;
  environments: string[];
  /** Active (not deleted) apps in the project. */
  app_count: number;
  /** The user's effective project role: the highest any source grants. */
  role: ProjectRole;
}

/** A project role (#753 D1); org owners and admins are admin on every project. */
export type ProjectRole = "admin" | "editor" | "viewer";

export interface ContextOrg {
  id: string;
  slug: string;
  name: string;
  role: OrgRole;
  projects: ContextProject[];
  /** The organization requires two-factor authentication of its members. Absent from older servers. */
  require_two_factor?: boolean;
}

/**
 * The console sections this install has released (`sections.*` in the server configuration),
 * the same for every user. A section that is off shows "Coming soon".
 */
export interface Sections {
  incidents: boolean;
  errors: boolean;
  notification_channels: boolean;
  detectors: boolean;
  /** Session replay of the browser app (ADR 0020). */
  rum?: boolean;
  /** The Logs page (ADR 0025). */
  logs?: boolean;
}

/** `GET /users/me/context` (#286): everything the app shell needs in one call. */
export interface UserContext {
  user: User;
  orgs: ContextOrg[];
  last_project_slug: string | null;
  onboarding: OnboardingState;
  /** Allowed actions keyed by project slug. */
  capabilities: Record<string, string[]>;
  /** Absent from a server that predates the switches: then no section is released. */
  sections?: Sections;
  /**
   * An organization requires two-factor authentication and the user has none: the session can
   * only set it up (everything else answers 403 `two_factor_required`) until it is refreshed after.
   */
  two_factor_setup_required?: boolean;
}

/** `GET /users/me/sessions` item (SessionInfo in the spec): one live sign-in of the user. */
export interface SessionInfo {
  /** Changes on every refresh. */
  id: string;
  /** Derived from the user agent at sign-in, e.g. "Chrome on macOS". */
  device_label: string;
  user_agent: string;
  /** Client IP of the last sign-in or refresh; null when unknown. */
  ip: string | null;
  amr: AuthMethod[] | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  /** The session the request was made with. */
  current: boolean;
}

/** `GET /orgs` item and `GET /orgs/{slug}` (#279). */
export interface Org {
  id: string;
  slug: string;
  name: string;
  role: OrgRole;
  allowed_domains?: string[];
  /** `allowed_domains` in order with their DNS verification (#1278). */
  domains?: OrgDomain[];
  project_count?: number;
  member_count?: number;
  created_at?: string;
}

/**
 * A listed email domain and its DNS proof. Only a verified domain can be used for SSO or keeps
 * other organizations from listing it.
 */
export interface OrgDomain {
  domain: string;
  verified: boolean;
  verified_at?: string;
  /** The TXT record value to add on the domain itself (`apilens-verification=…`). */
  txt_record?: string;
}

/** `PATCH /orgs/{slug}` (#279): omitted fields are left unchanged. */
export interface UpdateOrgRequest {
  name?: string;
  /** Must equal the current slug (`slug_immutable` otherwise). */
  slug?: string;
  /** Replaces the list: lower-case hostnames, no public email providers (`domain_not_allowed`). */
  allowed_domains?: string[];
}

/** Role a user gets when they join through their first SSO sign-in. */
export type SSODefaultRole = Exclude<OrgRole, "owner">;

/** `GET`/`PUT /orgs/{slug}/sso` (#300): the organization's OIDC connection. */
export interface SSOConnection {
  issuer: string;
  client_id: string;
  /** Always the mask `********`: the secret is write-only. */
  client_secret: string;
  domains: string[] | null;
  enforce: boolean;
  default_role: SSODefaultRole;
  /** The redirect URI to register with the identity provider. */
  redirect_uri: string;
  /** Where an SSO sign-in to the organization starts. */
  start_url: string;
  created_at: string;
  updated_at: string;
  /** The last successful sign-in through the connection; null if none yet. */
  last_login_at: string | null;
}

/** `PUT /orgs/{slug}/sso` (#300). Omit `client_secret` (or send the mask) to keep the stored one. */
export interface PutSSORequest {
  issuer: string;
  client_id: string;
  client_secret?: string;
  domains: string[];
  enforce?: boolean;
  default_role?: SSODefaultRole;
}

/** `POST /orgs/{slug}/sso/test` (#300): the OIDC discovery outcome; `ok: false` carries `error`. */
export interface SSOTestResult {
  ok: boolean;
  issuer: string;
  error?: "unreachable" | "bad_status" | "invalid_document" | "issuer_mismatch" | "missing_endpoints";
  http_status?: number;
  authorization_endpoint?: string;
  token_endpoint?: string;
  userinfo_endpoint?: string;
  jwks_uri?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
}

/** `GET /orgs/{slug}/members` item (#280): a member with their user, role and dates. */
export interface Member {
  user: { id: string; email: string; name: string; avatar_url: string };
  role: OrgRole;
  joined_at: string;
  /** Null when they never signed in. */
  last_login_at: string | null;
}

/** The roles an invitation can carry (`owner` comes only from a role change or a transfer). */
export type InviteRole = Exclude<OrgRole, "owner">;

/** One address of `POST /orgs/{slug}/invitations` (#281). */
export interface InviteEntry {
  email: string;
  role: InviteRole;
}

/** `GET /orgs/{slug}/invitations` item (#281): a pending invitation, maybe past its expiry. */
export interface Invitation {
  id: string;
  email: string;
  role: InviteRole;
  created_at: string;
  /** When the emailed link stops working; a pending invitation past it can still be resent. */
  expires_at: string;
  /** When it was last resent; null if never. */
  resent_at: string | null;
  /** Who sent it; absent once their account is gone. */
  invited_by?: { id: string; email: string; name: string };
  /** The project roles the invitee gets on accepting (#753 D4); empty when none. */
  project_grants: InvitationProjectGrant[] | null;
}

/** A project role an invitation carries (`InvitationProjectGrant`). */
export interface InvitationProjectGrant {
  project_id: string;
  /** The project's slug. */
  project: string;
  project_name: string;
  role: ProjectRole;
}

/** A project role every invitation of one `POST /orgs/{slug}/invitations` carries (`ProjectGrantEntry`, #809). */
export interface ProjectGrantEntry {
  /** The project's slug. */
  project: string;
  role: ProjectRole;
}

/** `POST /orgs/{slug}/invitations` result, one per requested address in request order. */
export interface InviteResult {
  email: string;
  status: "invited" | "replaced" | "already_member" | "duplicate" | "invalid_email";
  /** The invitation, when one was emailed (invited, replaced). */
  invitation?: Invitation;
}

/** `GET /users/me/invitations` item: a pending invitation to the signed-in user's verified address. */
export interface MyInvitation {
  id: string;
  org_slug: string;
  org_name: string;
  role: "admin" | "member" | "viewer";
  /** Who sent it (name, or email when they have none); empty once their account is gone. */
  invited_by_name: string;
  expires_at: string;
}

export interface CreateOrgRequest {
  name: string;
  slug: string;
}

/** `GET /orgs/slug-available` and `GET /projects/slug-available` (#278, #284). */
export interface SlugAvailability {
  available: boolean;
  suggestions: string[];
  /** Organizations only: why it is not available. */
  reason?: "taken" | "reserved";
  /** Organizations only: colleagues at the user's company domain use it. */
  same_domain?: boolean;
  /** Organizations only: the user's own recently deleted organization had it; restorable. */
  yours_deleted?: { name: string; deleted_at: string; restore_before: string };
}

/** `GET /projects/{slug}` and list items (#284). */
export interface Project {
  id: string;
  slug: string;
  name: string;
  org_slug?: string;
  environments: string[];
  created_at?: string;
  /** The project's source repository (https), null when none is set (#791). */
  repository_url?: string | null;
  /** A commit's URL with `{commit}` for the URL-encoded id; null when unset or the host's layout is unknown. */
  commit_url_template?: string | null;
  /** A release's URL with `{release}` for the URL-encoded name; null like `commit_url_template`. */
  release_url_template?: string | null;
}

/** `PATCH /projects/{slug}`: only the fields sent change; `repository_url: ""` removes the link. */
export interface UpdateProjectRequest {
  repository_url?: string;
  /** Trimmed; 1 to 100 characters (#805). */
  name?: string;
  /** Trimmed; at most 280 characters, "" clears it (#805). */
  description?: string;
  /** Releases ADR 0026: which release is "next" and when an issue counts as regressed. */
  release_ordering?: ReleaseOrdering;
}

export interface CreateProjectRequest {
  name: string;
  slug: string;
  environments?: string[];
}

/**
 * `apps:create` is set by the server on an ingest key that may create apps (`can_create_apps`).
 * `rum` is a browser key (ADR 0019): it carries no other scope.
 */
export type ApiKeyScope = "ingest" | "read" | "apps:create" | "rum";

/** An app a key has sent data for (`KeyApp`); `apps_seen` lists the most recent first. */
export interface KeyApp {
  app_id: string;
  slug: string;
  name: string;
  first_seen_at: string;
  last_seen_at: string;
}

/** `GET /projects/{slug}/api-keys` item (#285). */
export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[] | null;
  /** Data with an app name the project does not have yet creates that app. */
  can_create_apps: boolean;
  /** The apps the key may send data for; null for every app. */
  app_ids: string[] | null;
  /** The apps the key has sent data for, most recent first. */
  apps_seen: KeyApp[] | null;
  last_used_at: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  /** Who created the key; absent when unknown or once their account is deleted. */
  created_by?: KeyCreator;
  /** The environments the key may send data for; null for every environment. */
  environments: string[] | null;
  /** The origins a browser key (scope `rum`) accepts events from; null for every other key. */
  allowed_origins: string[] | null;
  /** The client IP of the last ingest request; null if never used or not recorded. */
  last_used_ip: string | null;
  /** The SDK name and version of the last ingest request (`apilenss/0.5.0`); null if none. */
  last_used_sdk: string | null;
  /** Records per minute the ingest edge accepts with this key; null for no per-key limit. */
  rate_limit_per_minute: number | null;
  /** The key this one replaced in a rotation; null otherwise. */
  rotated_from: string | null;
  /** The key that replaced this one; it keeps working until `expires_at` (the overlap). */
  rotated_to: string | null;
}

/** Who created a key (`KeyCreator`): their name, or their email when they have not set one. */
export interface KeyCreator {
  id: string;
  name: string;
}

export interface CreateApiKeyRequest {
  name: string;
  scopes: ApiKeyScope[];
  expires_at?: string;
  /** Default true for ingest keys; a key limited to apps never creates apps. */
  can_create_apps?: boolean;
  /** Omitted for every app. */
  app_ids?: string[];
  /** Pin the key to these environments of the project; omitted for every environment. */
  environments?: string[];
  /** Omitted for no per-key limit. */
  rate_limit_per_minute?: number;
}

/** `PUT /projects/{slug}/api-keys/{id}/access`. */
export interface UpdateApiKeyAccessRequest {
  can_create_apps: boolean;
  app_ids: string[] | null;
}

/** `POST /projects/{slug}/api-keys`: the raw `key` is returned exactly once. */
export interface CreatedApiKey extends ApiKey {
  key: string;
}

/** How long a rotated key keeps working (`RotateAPIKeyInputBody.overlap`), never past its expiry. */
export type RotateOverlap = "none" | "24h" | "7d";

/** `POST /projects/{slug}/api-keys/{id}/rotate`: the new key (raw `key` once) and the rotated one. */
export interface RotatedApiKey extends CreatedApiKey {
  /** The rotated key: `rotated_to` names the new key, `expires_at` ends the overlap window. */
  previous: ApiKey;
}

/** `GET /projects/{slug}/ingest-status` (#287). */
export interface IngestStatus {
  received: boolean;
  first_at: string | null;
  last_at: string | null;
  count_1h: number;
}

// Project access (#753 D1-D4) and the audit log (D7). Shapes as in api/openapi/apilens.v1.json.

/** What org members get on a project without a direct grant (#753 D2). */
export type DefaultAccess = "org_role" | "viewer" | "none";

/** Where a person's project role comes from. */
export type AccessSourceKind = "org_role" | "default" | "direct";

/** One reason a person has a role on the project (`AccessSource`). */
export interface AccessSource {
  kind: AccessSourceKind;
  /** The project role this source grants. */
  role: ProjectRole;
  /** The organization role it comes from; absent for `direct`. */
  org_role?: OrgRole;
}

/** A person with access to a project (`AccessMember`), as `GET /projects/{slug}/access` lists them. */
export interface AccessMember {
  user_id: string;
  name: string;
  email: string;
  avatar_initials: string;
  /** The highest role any source grants (#753 D3). */
  effective_role: ProjectRole;
  /** Every source, in the order org_role, default, direct. */
  sources: AccessSource[] | null;
  /** The role granted directly on the project; null without a direct grant. */
  direct_role: ProjectRole | null;
  /** When the direct role was granted, or when the person joined the organization without one. */
  added_at: string;
  /** Who granted the direct role; absent without one or once their account is deleted. */
  added_by?: { id: string; name: string };
  /** When the person last signed in; null if never. */
  last_active_at: string | null;
}

/** `GET /projects/{slug}/access`: one page of the people with access, by email. */
export interface ProjectAccess {
  default_access: DefaultAccess;
  members: AccessMember[] | null;
  /** Empty on the last page. */
  next_cursor: string;
}

/** The filters and page of `GET /projects/{slug}/access`. */
export interface ProjectAccessQuery {
  /** Substring of name or email, case-insensitive. */
  q?: string;
  /** Effective role. */
  role?: ProjectRole;
  /** People with a source of this kind. */
  source?: AccessSourceKind;
  limit?: number;
  cursor?: string;
}

/** `PATCH /projects/{slug}/access` (with or without `dry_run`). */
export interface DefaultAccessChange {
  /** The default access now; unchanged on a dry run. */
  default_access: DefaultAccess;
  previous_default_access: DefaultAccess;
  /** How many people lose (or on a dry run would lose) access; 0 unless the default becomes none. */
  lose_access: number;
  dry_run: boolean;
}

/** Whose audit log a read covers: an organization's (every project) or one project's. */
export type AuditScope = { org: string } | { project: string };

/** Who did an audited action (`AuditActor`). */
export interface AuditActor {
  type: "user" | "system";
  /** The user's id; absent for system. */
  id?: string;
  /** Their name (or email) when recorded; "System" for system; empty when unknown. */
  label: string;
}

/** What an audited action acted on (`AuditTarget`). */
export interface AuditTarget {
  /** api_key, member, app, project, ... */
  type: string;
  id: string;
  /** Its name when recorded, readable after it is gone. */
  label: string;
}

/** One audit event (`AuditEvent`); `changes` never holds secrets. */
export interface AuditEvent {
  id: string;
  time: string;
  /** noun.verb, e.g. `api_key.created`. */
  action: string;
  actor: AuditActor;
  /** Empty when unknown. */
  ip: string;
  user_agent: string;
  /** Empty outside a request. */
  request_id: string;
  target?: AuditTarget;
  /** On the organization list: the project of a project event; absent for an org-wide event. */
  project?: { slug: string; name: string };
  /** `{previous, next}` for a change; null otherwise. */
  changes: { previous?: Record<string, unknown>; next?: Record<string, unknown> } | null;
}

/** `GET .../audit-events`: newest first. */
export interface AuditEvents {
  events: AuditEvent[] | null;
  /** Empty on the last page. */
  next_cursor: string;
  /** How many days events are kept; 0 means forever. */
  retention_days: number;
}

/** The filters of `GET .../audit-events` and its CSV export. */
export interface AuditFilters {
  /** Only events this user did. */
  actor?: string;
  /** One action, or every action with a prefix when it ends with a dot (`api_key.`). */
  action?: string;
  target_type?: string;
  /** RFC 3339; at or after. */
  from?: string;
  /** RFC 3339; before. */
  to?: string;
  /** Substring of the target label, case-insensitive. */
  q?: string;
}

/** The filters and page of `GET .../audit-events`. */
export interface AuditQuery extends AuditFilters {
  limit?: number;
  cursor?: string;
}

/** `GET .../audit-events/actions` item: an action offered as a filter, in catalogue order. */
export interface AuditAction {
  action: string;
  /** Its display name (`API key created`). */
  label: string;
}

// Query role (internal/analytics/query, #295): with a session the project is the `project` query parameter
// and the caller needs `project.view`. Shapes as in api/openapi/apilens.v1.json.

/** Time range of the traffic operations, ending now. */
export type QueryRange = "1h" | "6h" | "24h" | "7d";
/** The ranges the Issue reads take: the dashboard ranges and 30 days. */
export type IssueRange = QueryRange | "30d";

/** One row of `GET /requests`, newest first. */
export interface RequestRow {
  /** Opaque request id for `GET /requests/{id}` (#577); the request drawer (#588) reads it. */
  id?: string;
  timestamp: string;
  method: string;
  /** Route template, e.g. `/orders/{id}`. */
  path: string;
  /** The URL as requested, e.g. `/orders/42?full=1`. */
  raw_path: string;
  status_code: number;
  response_time_ms: number;
  environment: string;
  consumer_id: string;
  consumer_name: string;
  trace_id: string;
  /** Request and response body sizes in bytes (#576). */
  request_size?: number;
  response_size?: number;
  /** Summed duration of the request's database calls, in ms, from its dependency summary; absent when it carries none. */
  db_ms?: number;
  /** Summed duration of its outbound HTTP calls, in ms; absent without a dependency summary. */
  http_ms?: number;
  /** False when the SDK sampled the request out: a base record without headers or bodies. */
  sampled?: boolean;
  consumer_group?: string;
  ip_address?: string;
  app_id?: string;
}

/** A field error of a rejected request (usually a 422), as `GET /requests/{id}` parses it (#577). */
export interface RequestValidationError {
  loc: string;
  msg: string;
  type: string;
}

/**
 * One request as `GET /requests/{id}` answers it (#577): the log row plus what only the request
 * drawer (#588) shows. Headers and bodies are the stored text, redaction (`[redacted]`, `[masked]`)
 * and truncation (`...[truncated]`) markers kept; empty when the SDK did not capture them.
 */
export interface RequestDetail extends RequestRow {
  id: string;
  span_id: string;
  user_agent: string;
  base_url: string;
  release: string;
  commit: string;
  request_headers: string;
  response_headers: string;
  request_body: string;
  response_body: string;
  attributes: Record<string, string> | null;
  validation_errors: RequestValidationError[] | null;
}

/** One span of a trace, as `GET /requests/{id}` and `GET /traces/{trace_id}` answer it. */
export interface TraceSpan {
  span_id: string;
  parent_span_id: string;
  name: string;
  kind: string;
  service_name: string;
  start: string;
  duration_ms: number;
  status: string;
  status_code: number;
  /** Status description, e.g. why the span failed; empty when none was reported. */
  status_message: string;
  attributes: Record<string, string> | null;
  /** Timestamped span events, oldest first, e.g. an `exception` event with exception.* attributes. */
  events: TraceSpanEvent[] | null;
  /** Spans this span links to. */
  links: TraceSpanLink[] | null;
}

/** One timestamped event inside a span. */
export interface TraceSpanEvent {
  time: string;
  name: string;
  attributes: Record<string, string> | null;
}

/** A link from a span to another span. */
export interface TraceSpanLink {
  trace_id: string;
  span_id: string;
}

/**
 * One log line of a trace. For an `apilens.exception` log, `payload` holds the full exception
 * (type, message, frames, chained causes; at most 64 KiB with head and tail kept).
 */
export interface TraceLog {
  timestamp: string;
  level: string;
  message: string;
  logger_name: string;
  span_id: string;
  payload: string;
  attributes: Record<string, string> | null;
}

/** `GET /requests/{id}`: the request with the spans and logs of its trace, oldest first. */
export interface RequestDetailRead {
  request: RequestDetail;
  spans: TraceSpan[] | null;
  logs: TraceLog[] | null;
  /** The request's dependency summary: exact when the SDK counted it, an estimate when built from stored spans, null when neither. Absent from older servers. */
  deps?: RequestDeps | null;
  /** True when the trace had more than 10,000 spans or 2,000 logs and the rest were left out. */
  trace_truncated: boolean;
}

/** `GET /traces/{trace_id}`: the spans (at most 10,000) and logs (at most 2,000) of one trace. */
export interface TraceRead {
  trace_id: string;
  spans: TraceSpan[] | null;
  logs: TraceLog[] | null;
  /** The API requests of the trace, in the order they started (at most 20). Absent from older servers. */
  requests?: TraceRequest[] | null;
  truncated: boolean;
  /** What the trace is, with the reason the stored data gives. Absent from older servers. */
  attribution?: TraceAttribution;
  /** Performance findings in the trace, in span order; empty until the trace has been scanned. Absent from older servers. */
  performance_issues?: TracePerformanceFinding[] | null;
}

/** One API request of a trace: which endpoint and consumer made it, and the id that opens it. */
export interface TraceRequest {
  id: string;
  span_id: string;
  method: string;
  path: string;
  status_code: number;
  timestamp: string;
  response_time_ms: number;
  consumer_id: string;
  environment: string;
  /** False when the SDK sampled the request out. Absent from older servers. */
  sampled?: boolean;
  /** As `RequestDetailRead.deps`. */
  deps?: RequestDeps | null;
}

/** One group of a request's dependency summary. */
export interface RequestDep {
  kind: string;
  system: string;
  target: string;
  operation: string;
  calls: number;
  errors: number;
  total_ms: number;
  max_ms: number;
}

/** The dependency summary of one request. Estimated ones are built from stored spans (a lower bound) and are in no aggregate. */
export interface RequestDeps {
  estimated: boolean;
  /** Only with `estimated`: the trace had more spans than the estimate read. */
  truncated: boolean;
  /** Only with `estimated`: the stored dependency spans it was built from. */
  spans: number;
  groups: RequestDep[];
}

export type TraceKind = "request" | "job" | "unattributed";
/** Why a trace has no request, as far as the stored data says; "" when nothing stored explains it. */
export type TraceReason = "" | "background_job" | "no_request_found" | "not_attributed_yet";

/** What one trace is, on `GET /traces/{trace_id}`. */
export interface TraceAttribution {
  kind: TraceKind;
  reason: TraceReason;
  job_name: string;
  method: string;
  path: string;
  consumer_id: string;
  /** The trace has no stored span and every request of it was sampled out by the SDK. */
  detail_sampled_out: boolean;
}

/** `GET /traces/{trace_id}/summary` (ADR 0028): what one trace is, in numbers. Real counts, not cut at the limits of the light trace. */
/** The page view whose fetch or XHR call carried the trace (real user monitoring), with its web vitals. */
export interface TraceBrowser {
  view_path: string;
  browser_name: string;
  browser_version: string;
  os_name: string;
  /** When the page view began (navigation start for a document load, which vitals count from); null when not received. Absent from older servers. */
  view_start?: string | null;
  vitals: { name: "LCP" | "INP" | "CLS" | "FCP" | "TTFB"; value: number }[];
  /** The fetch or XHR call that started the trace, as the browser recorded it: the trace's root. Absent from older servers. */
  call?: TraceBrowserCall;
}

/** The browser call behind a trace: its span id is the server's first span's parent. */
export interface TraceBrowserCall {
  span_id: string;
  method: string;
  url_host: string;
  url_path: string;
  status_code: number;
  start: string;
  duration_ms: number;
}

export interface TraceSummary {
  trace_id: string;
  start: string;
  /** Of the root span, else from the first stored span to the last; without spans, of the first request. */
  duration_ms: number;
  status: "ok" | "error";
  spans: number;
  errors: number;
  logs: number;
  /** Distinct error groups among the trace's error logs (by fingerprint). Absent from older servers. */
  issues?: number;
  /** The release the spans (else the first request) were recorded with; "" when none. Absent from older servers. */
  release?: string;
  /** The user agent of the first API request; "" without requests. Absent from older servers. */
  client?: string;
  /** The browser page whose call made the trace, when real user monitoring linked one. Absent from older servers. */
  browser?: TraceBrowser | null;
  has_root: boolean;
  root_name: string;
  root_status_code: number;
  environment: string;
  services: string[];
  db_calls: number;
  db_ms: number;
  http_calls: number;
  http_ms: number;
  /** Oldest first, at most 20. */
  requests: TraceRequest[];
  attribution: TraceAttribution;
  /** At most 50. */
  performance_issues: TracePerformanceFinding[];
  /** Only rows within a day of the start time asked for were read, so there may be more. */
  range_limited: boolean;
}

/** A span as a waterfall draws it. */
export interface LightSpan {
  span_id: string;
  parent_span_id: string;
  name: string;
  /** Open: OpenTelemetry's kinds, or `db` and `http` from API Lens SDKs. */
  kind: string;
  service_name: string;
  start: string;
  duration_ms: number;
  /** ok, error or unset. */
  status: string;
  status_code: number;
  dep_kind: DependencyKind | "";
  has_exception: boolean;
}

/** A log as a waterfall draws it. */
export interface LightLog {
  /** For `GET /logs/{id}`. */
  id: string;
  span_id: string;
  timestamp: string;
  level: string;
  /** The first 300 characters. */
  message: string;
  message_truncated: boolean;
  exception: boolean;
}

/** `GET /traces/{trace_id}/spans` (ADR 0028): the spans and logs of one trace, without their details. */
export interface LightTrace {
  trace_id: string;
  /** Oldest first, at most 10,000. */
  spans: LightSpan[];
  /** Oldest first, at most 2,000. */
  logs: LightLog[];
  spans_truncated: boolean;
  logs_truncated: boolean;
  /** As `TraceSummary.range_limited`. */
  range_limited: boolean;
}

/** `GET /traces/{trace_id}/spans/{span_id}` (ADR 0028): one span with everything stored for it. */
export interface TraceSpanRead {
  trace_id: string;
  span: TraceSpan;
}

/** `GET /traces/{trace_id}/search` (ADR 0028): the spans of one trace that match a text. */
export interface TraceMatches {
  trace_id: string;
  /** In time order, at most 1,000. */
  span_ids: string[];
  /** How many match, listed or not. */
  total: number;
  range_limited: boolean;
}

/** One trace of `GET /traces` (ADR 0012): the trace index folded to one row. */
export interface TraceRow {
  trace_id: string;
  start: string;
  duration_ms: number;
  spans: number;
  errors: number;
  /** False when the trace's root span was not stored; the duration is then first span to last. */
  has_root: boolean;
  root_name: string;
  root_status_code: number;
  /** What the trace is, why it has no request, and the job's name for a job trace. Absent from older servers. */
  kind?: TraceKind;
  reason?: TraceReason;
  job_name?: string;
  /** The endpoint that made the trace; empty for a trace no request started. */
  method: string;
  path: string;
  consumer_id: string;
  environment: string;
  services: string[];
  db_calls: number;
  db_ms: number;
  http_calls: number;
  http_ms: number;
}

/** `GET /traces`: stored traces. Detailed traces are sampled, so this is not every request. */
export interface Traces {
  range: string;
  from: string;
  to: string;
  total: number;
  traces: TraceRow[];
  /** `cursor` of the next page in the same order; empty on the last page. */
  next_cursor: string;
}

/** The filters `GET /traces` and `GET /traces/histogram` share. */
export interface TraceFilterParams {
  range?: QueryRange;
  env?: string;
  from?: string;
  to?: string;
  app?: string;
  method?: string;
  path?: string;
  consumer?: string;
  status?: "ok" | "error";
  min_duration_ms?: number;
  /** Exclusive upper bound, in ms. */
  max_duration_ms?: number;
  /** Only traces with a stored span of this kind; with the dep_* ones, one span must match them all. */
  span_kind?: string;
  dep_kind?: DependencyKind;
  dep_system?: string;
  dep_target?: string;
  /** Only request, job or unattributed traces. */
  kind?: TraceKind;
  /** Only traces with a stored span whose name holds this text; one span meets it with the other span conditions. */
  span_name?: string;
  /** Only traces with a stored span this service recorded. */
  span_service?: string;
  /** Span attribute conditions `key:op:value`: traces with one stored span that meets them all. */
  attr?: string[];
}

/** One duration bucket of `GET /traces/histogram`: `[min_ms, max_ms)`, the last one open ended. */
export interface TraceHistogramBucket {
  min_ms: number;
  max_ms: number | null;
  traces: number;
}

/** A field of the trace list's facet panel. */
export type TraceFacetField = "status" | "kind" | "app" | "endpoint";

/** `GET /traces/facets`: one field's values among the stored traces of a filter (its own filter aside), most traces first. */
export interface TraceFacet {
  field: TraceFacetField;
  values: { value: string; traces: number }[];
  has_more: boolean;
}

/** The filters `GET /spans` and `GET /spans/timeline` take. */
/** `GET /spans/attributes`: keys (or one key's values) of the newest matching stored spans, with counts. */
export interface SpanAttributes {
  range: string;
  from: string;
  to: string;
  /** The key whose values these are; "" for keys. */
  key: string;
  values: { value: string; spans: number }[];
  /** More spans matched than were read: counts are of the newest. */
  sampled: boolean;
}

export interface SpanFilterParams {
  range?: QueryRange;
  from?: string;
  to?: string;
  env?: string;
  app?: string;
  service?: string;
  name?: string;
  span_kind?: string;
  dep_kind?: string;
  status?: "ok" | "error";
  method?: string;
  path?: string;
  min_duration_ms?: number;
  max_duration_ms?: number;
  /** Span attribute conditions `key:op:value`, all met. */
  attr?: string[];
}

/** One stored span of `GET /spans`, with the endpoint of its trace. */
export interface SpanListRow {
  span_id: string;
  trace_id: string;
  parent_span_id: string;
  start: string;
  duration_ms: number;
  name: string;
  service: string;
  kind: string;
  dep_kind: string;
  error: boolean;
  root_method: string;
  root_path: string;
  environment: string;
}

/** `GET /spans`: one page of stored spans. */
export interface SpanList {
  range: string;
  from: string;
  to: string;
  total: number;
  spans: SpanListRow[];
  next_cursor: string;
}

/** `GET /spans/timeline`: the stored spans of a filter (its status aside) per time bucket, with totals. */
export interface SpanTimeline {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  buckets: { ts: string; spans: number; ok: number; failed: number }[];
  total: number;
  failed: number;
  p50_ms: number;
  p95_ms: number;
}

/** One span of a trace's shape (`GET /traces/shapes`): when it ran, from the trace's first span, and whose it is. */
export interface TraceShapeSpan {
  span_id: string;
  parent_id: string;
  service: string;
  /** The app the span was sent for. */
  app_id: string;
  /** OpenTelemetry span kind: server, client, internal, producer or consumer. */
  kind: string;
  /** What a dependency call calls: db, http, cache, queue or other; "" otherwise. */
  dep_kind: string;
  name: string;
  start_ms: number;
  duration_ms: number;
  error: boolean;
}

/** A stored trace's spans in start order, for the list's timeline cell; `truncated` when only the first ones came. */
export interface TraceShape {
  trace_id: string;
  start: string;
  duration_ms: number;
  spans: TraceShapeSpan[];
  truncated: boolean;
}

/** One time bucket of `GET /traces/timeline`, oldest first: its stored traces by start, OK or failed. */
export interface TraceTimelineBucket {
  ts: string;
  traces: number;
  ok: number;
  failed: number;
}

/** `GET /traces/timeline`: the stored traces of a filter (its status aside) per time bucket, with totals. */
export interface TraceTimeline {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  buckets: TraceTimelineBucket[];
  total: number;
  failed: number;
  p50_ms: number;
  p95_ms: number;
}

/** `GET /traces/histogram`: the stored traces of a filter per duration bucket (its duration bounds aside). Sampled, like the list. */
export interface TraceHistogram {
  range: string;
  from: string;
  to: string;
  total: number;
  buckets: TraceHistogramBucket[];
}

/** One trace of `GET /traces/spans`: its matching stored spans counted, and the slowest of them. */
export interface SpanSearchRow {
  trace_id: string;
  matches: number;
  errors: number;
  first: string;
  total_ms: number;
  method: string;
  path: string;
  span_id: string;
  name: string;
  kind: string;
  service_name: string;
  duration_ms: number;
  status: string;
  dep_kind: string;
  dep_system: string;
  dep_target: string;
  dep_operation: string;
}

/** `GET /traces/spans`: traces found by a stored span. Only stored spans are searched (`searched`). */
export interface SpanSearch {
  range: string;
  from: string;
  to: string;
  searched: "stored_spans";
  traces: SpanSearchRow[];
  /** More traces match than were listed. */
  more: boolean;
}

export type DependencyKind = "db" | "http" | "cache" | "queue" | "other";

/** One dependency of `GET /dependencies`: exact numbers from the never-sampled request summaries. */
export interface DependencyRow {
  kind: DependencyKind;
  system: string;
  target: string;
  operation: string;
  /** Requests that called it at least once. */
  requests: number;
  calls: number;
  errors: number;
  total_ms: number;
  avg_ms: number;
  max_ms: number;
  /** Calls per request that called it; a high number is the N+1 signal. */
  calls_per_request: number;
  request_p50_ms: number;
  request_p95_ms: number;
  /** Its time over all request time in scope, 0 to 1; null when there were no requests. */
  share_of_request_ms: number | null;
  share_of_requests: number | null;
}

export interface DependencyKindTotal {
  kind: DependencyKind;
  calls: number;
  errors: number;
  total_ms: number;
}

/** `GET /dependencies`: what the project (or one endpoint) calls, largest total time first. */
export interface Dependencies {
  range: string;
  from: string;
  to: string;
  requests: number;
  request_ms: number;
  kinds: DependencyKindTotal[];
  dependencies: DependencyRow[];
  /** Dependencies past the 200 shown. */
  more: number;
}

/** One stored call of a dependency, from `GET /dependencies/spans`. */
export interface DependencySpan {
  trace_id: string;
  span_id: string;
  name: string;
  service_name: string;
  start: string;
  duration_ms: number;
  status: string;
  method: string;
  path: string;
  consumer_id: string;
  attributes: Record<string, string> | null;
}

export interface DependencySpans {
  range: string;
  from: string;
  to: string;
  spans: DependencySpan[];
}

/** `GET /dependencies/status-codes`: the stored calls to an outbound HTTP dependency by the status the remote answered with. From stored spans, so never a rate of every call. */
export interface DependencyStatusCodes {
  range: string;
  from: string;
  to: string;
  /** Stored outbound HTTP calls in scope: the raw spans the estimates below are built from. */
  stored_calls: number;
  /** Stored spans behind the estimates; the same number as `stored_calls`. */
  samples: number;
  /** Estimated calls in scope (each stored call weighed by the calls it stands for); the five classes below add up to it. */
  estimated_calls: number;
  /** 95% margin of `estimated_calls`; 0 when nothing was extrapolated. */
  margin: number;
  reliability: EstimateReliability;
  success: number;
  redirects: number;
  client_errors: number;
  server_errors: number;
  /** No response arrived, or the SDK reported no status. */
  no_status: number;
  /** Stored calls whose span status is error. */
  failed: number;
  codes: { status_code: number; calls: number }[];
}

/** How far to trust an estimate over stored spans (ADR 0018): `exact` when every span weighs 1, `low` under 30 samples or with a margin above a quarter of the estimate. */
export type EstimateReliability = "exact" | "high" | "low";

/** One dependency of `GET /dependencies/latency`: the duration of one call, estimated from stored spans. */
export interface DependencyLatencyRow {
  kind: DependencyKind;
  system: string;
  target: string;
  operation: string;
  /** Stored spans the estimates are computed from. */
  samples: number;
  estimated_calls: number;
  /** 95% margin of `estimated_calls`. */
  margin: number;
  reliability: EstimateReliability;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
}

/** `GET /dependencies/latency`: per-call latency of the dependencies with stored spans; one without a stored span is not listed. */
export interface DependencyLatency {
  range: string;
  from: string;
  to: string;
  dependencies: DependencyLatencyRow[];
  more: number;
}

/** One span name of one service, from `GET /traces/span-stats`. Every number is an estimate from stored spans. */
export interface SpanStatRow {
  service_name: string;
  kind: string;
  name: string;
  samples: number;
  estimated_count: number;
  /** 95% margin of `estimated_count`. */
  margin: number;
  reliability: EstimateReliability;
  estimated_total_ms: number;
  avg_ms: number;
  p50_ms: number;
  p95_ms: number;
  /** Estimated share of runs that failed, 0 to 1. */
  error_rate: number;
}

export type SpanStatsSort = "estimated_total_ms" | "p95_ms" | "estimated_count";

/** `GET /traces/span-stats`: where the time of the stored traces goes, by span name. */
export interface SpanStats {
  range: string;
  from: string;
  to: string;
  spans: SpanStatRow[];
  /** More span names match than were listed. */
  more: boolean;
}

/** One session replay (ADR 0020): the recording of one RUM session, summed over its segments. */
export interface RumReplay {
  /** The RUM session; also the recording's id. */
  session_id: string;
  app_id: string;
  environment: string;
  /** `session`: recorded from the start. `buffer`: kept because an error happened. */
  replay_type: "session" | "buffer";
  started_at: string;
  ended_at: string;
  duration_ms: number;
  segments: number;
  recorder_events: number;
  size_bytes: number;
  /** Segment 0 is stored and none after it is missing. */
  playable: boolean;
  /** The last segment arrived in the last 30 seconds. */
  live: boolean;
  release?: string;
  browser_name?: string;
  browser_version?: string;
  os_name?: string;
  device_type?: string;
  views: number;
  calls: number;
  /** Calls with no response or a 4xx or 5xx status. */
  failed_calls: number;
  errors: number;
  first_view?: string;
  first_path?: string;
  /** Only when the list was searched: the first click or console line of the recording that matched. */
  match?: RumReplayMatch;
}

/** Where in a recording a search matched (ADR 0024). */
export interface RumReplayMatch {
  kind: "click" | "console";
  at: string;
  /** `at` minus the recording's `started_at`, in milliseconds. */
  offset_ms: number;
  /** For a click: the element, as a selector. */
  target?: string;
  /** For a console line: its level. */
  level?: string;
  /** For a click: what the element said, when text is not masked. For a console line: the message. */
  text?: string;
}

/** `GET /rum/replays`: the recordings in a window, the latest started first. */
export interface RumReplays {
  range: string;
  from: string;
  to: string;
  replays: RumReplay[];
  /** Recordings that match, over every page. */
  total: number;
  more: boolean;
}

/** The p75 of each Core Web Vital (ADR 0019); one is absent when no view reported it. */
export interface RumVitals {
  lcp_ms?: number;
  inp_ms?: number;
  /** Cumulative Layout Shift, a unitless score. */
  cls?: number;
  fcp_ms?: number;
  ttfb_ms?: number;
}

/** One page of the Real users overview, ranked by how much it needs fixing. */
export interface RumOverviewPage {
  /** The view's route template (`/orders/{id}`), or its path when the SDK was given no name. */
  page: string;
  views: number;
  errors: number;
  vitals: RumVitals;
  /** 0 to 100; absent when none of its views reported a vital. */
  score?: number;
  /** Its vital that scores lowest. */
  worst?: "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
}

/** `GET /rum/overview`: how the browser app did for its users in a window. Counts are estimated by sampling weight. */
export interface RumOverview {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  summary: {
    sessions: number;
    page_views: number;
    errors: number;
    vitals: RumVitals;
    /** 0 to 100 from the p75s (LCP 30, INP 30, CLS 15, FCP 15, TTFB 10); absent when no vital was reported. */
    score?: number;
  };
  /** Sessions per bucket, every bucket listed. */
  points: { ts: string; sessions: number }[];
  /** Pages to fix first, at most 10. */
  pages: RumOverviewPage[];
}

/** One stored segment of a recording, without its recorder events. */
export interface RumReplaySegment {
  segment_id: number;
  started_at: string;
  ended_at: string;
  events: number;
  size_bytes: number;
  has_full_snapshot: boolean;
}

/** One event of the recording's session, for the timeline next to the player. */
export interface RumReplayEvent {
  timestamp: string;
  type: "view" | "resource" | "error";
  view_id: string;
  view_name: string;
  view_path: string;
  method?: string;
  url_host?: string;
  url_path?: string;
  /** Absent when the call got no response. */
  status_code?: number;
  duration_ms?: number;
  trace_id?: string;
  error_type?: string;
  message?: string;
  handled?: boolean;
}

/** `GET /rum/replays/{session_id}`. */
export interface RumReplayDetail {
  replay: RumReplay;
  segments: RumReplaySegment[];
  events: RumReplayEvent[];
  events_capped: boolean;
}

/** `GET /rum/replays/{session_id}/segments`: recorder events in the recorder's own format, for the player. */
export interface RumReplaySegmentsPage {
  segments: { segment_id: number; events: unknown[] }[];
  /** Segment to ask for next; absent when no stored segment follows. */
  next?: number;
}

/** The scope the dependency reads share. */
export interface DependencyScopeQuery {
  range?: QueryRange;
  env?: string;
  from?: string;
  to?: string;
  app?: string;
  method?: string;
  path?: string;
}

/** One dependency, or every dependency of a kind, system or operation; `has_target` matches an empty target exactly. */
export interface DependencyFilterQuery {
  kind?: DependencyKind;
  system?: string;
  target?: string;
  has_target?: boolean;
  operation?: string;
}

/** Where the time of a set of requests went (`GET /dependencies/timeseries`), all in summed milliseconds. */
export interface DependencyTime {
  requests: number;
  request_ms: number;
  db_ms: number;
  http_ms: number;
  cache_ms: number;
  queue_ms: number;
  other_ms: number;
  /** request_ms less the dependency time, never below 0. */
  app_ms: number;
  /** Calls, failed calls and time of the dependency the read named (every dependency without one). */
  calls: number;
  errors: number;
  total_ms: number;
}

export interface DependencyTimePoint extends DependencyTime {
  ts: string;
}

/** `GET /dependencies/timeseries`: exact, from the request and dependency rollups. */
export interface DependencyTimeseries {
  range: QueryRange;
  from: string;
  to: string;
  bucket_seconds: number;
  totals: DependencyTime;
  points: DependencyTimePoint[];
}

/** One endpoint that calls a dependency (`GET /dependencies/endpoints`). */
export interface DependencyEndpoint {
  method: string;
  path: string;
  /** Every request of the endpoint in the window. */
  requests: number;
  request_ms: number;
  /** Requests that called the dependency at least once. */
  calling_requests: number;
  calls: number;
  errors: number;
  total_ms: number;
  avg_ms: number;
  calls_per_request: number;
  /** errors / calls, 0 to 1. */
  error_rate: number;
  /** Its time over the endpoint's own response time; null when the endpoint has none. */
  share_of_request_ms: number | null;
  share_of_requests: number | null;
}

export interface DependencyEndpoints {
  range: string;
  from: string;
  to: string;
  endpoints: DependencyEndpoint[];
  more: number;
}

/** One app's dependency time (`GET /dependencies/apps`). */
export interface DependencyApp {
  app_id: string;
  slug: string;
  name: string;
  requests: number;
  request_ms: number;
  dependency_ms: number;
  db_ms: number;
  http_ms: number;
  other_ms: number;
  calls: number;
  errors: number;
  /** dependency_ms / request_ms; null when the app has no response time. */
  share_of_request_ms: number | null;
}

export interface DependencyApps {
  range: string;
  from: string;
  to: string;
  apps: DependencyApp[];
}

/** One consumer's dependency time (`GET /dependencies/consumers`), read from the request rows. */
export interface DependencyConsumer {
  consumer_id: string;
  consumer_name: string;
  requests: number;
  request_ms: number;
  /** Requests that carry a dependency summary; 0 means none was counted for the consumer. */
  summary_requests: number;
  calling_requests: number;
  calls: number;
  errors: number;
  total_ms: number;
  db_ms: number;
  http_ms: number;
  /** Null when no request of the consumer carries a dependency summary. */
  db_ms_per_request: number | null;
  http_ms_per_request: number | null;
  total_ms_per_request: number | null;
}

export interface DependencyConsumers {
  range: string;
  from: string;
  to: string;
  consumers: DependencyConsumer[];
  more: number;
}

/**
 * The filters of `GET /requests` (#576), as query parameters: equality on env, app (id, #974),
 * method, path, consumer, group and IP; case-insensitive substrings on the URL and the bodies; status codes,
 * classes and ranges (`4xx,500-503`); inclusive size and latency bounds; sampled `true`/`false`.
 */
export type RequestLogFilters = Partial<
  Record<
    | "env"
    | "app"
    | "method"
    | "status"
    | "path"
    | "url_contains"
    | "payload_contains"
    | "consumer_id"
    | "consumer_group"
    | "ip"
    | "request_size_min"
    | "request_size_max"
    | "response_size_min"
    | "response_size_max"
    | "latency_min"
    | "latency_max"
    | "sampled",
    string
  >
>;

/** A narrower window inside the range (#587), RFC 3339; `GET /requests` and its timeline clamp it to the range. */
export interface RequestWindow {
  from?: string;
  to?: string;
}

/** Explore's conditions (#1052): repeatable `field:op:value` values of the `filter` parameter. */
export interface RequestConditions {
  filter?: readonly string[];
}

/** A stored log level (ADR 0025), lowest first. */
export type LogLevel = "TRACE" | "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL";

/** `GET /logs` row: one application log. */
export interface LogRow {
  /** Opaque id for `GET /logs/{id}`. */
  id: string;
  timestamp: string;
  app_id: string;
  environment: string;
  level: LogLevel;
  /** OTel severity, 1-24. */
  severity_number: number;
  message: string;
  /** The message before its parameters were filled in; empty when the SDK sent none. */
  message_template: string;
  logger_name: string;
  origin: string;
  /** The request the log was written in; empty outside a request. */
  endpoint_method: string;
  endpoint_path: string;
  status_code: number;
  consumer_id: string;
  consumer_name: string;
  trace_id: string;
  span_id: string;
  /** The span id of the request the log was written in; empty outside a request or from older SDKs. */
  request_span_id: string;
  /** Only the keys asked for with `attr`. */
  attributes?: Record<string, string>;
}

/** `GET /logs`: a page of logs, newest first. */
export interface LogList {
  logs: LogRow[] | null;
  /** Pass as `cursor` for the next (older) page; empty on the last page. */
  next_cursor: string;
}

/** The request a log was written in, as `GET /logs/{id}` summarises it. */
export interface LogRequest {
  /** Opaque request id for `GET /requests/{id}`. */
  id: string;
  timestamp: string;
  method: string;
  path: string;
  status_code: number;
  response_time_ms: number;
  consumer_id: string;
  consumer_name: string;
  /** span: found by the request span id the SDK stamped; trace: by the log's trace. */
  link: "span" | "trace";
  /** What the request detail holds: headers or bodies, a base record only, or neither. */
  capture: "captured" | "sampled_out" | "not_stored";
}

/** `GET /logs/{id}`: one log with every attribute and the request it was written in. */
export interface LogDetail {
  log: LogRow;
  attributes: Record<string, string> | null;
  numbers: Record<string, number> | null;
  payload: string;
  release: string;
  code: { file: string; line: number; function: string } | null;
  request: LogRequest | null;
}

/** One bucket of `GET /logs/timeline`: logs per level. */
export interface LogTimelineBucket {
  ts: string;
  total: number;
  trace: number;
  debug: number;
  info: number;
  warning: number;
  error: number;
  critical: number;
}

/** `GET /logs/timeline`: the filtered logs counted per bucket and level. */
export interface LogTimeline {
  from: string;
  to: string;
  bucket_seconds: number;
  buckets: LogTimelineBucket[] | null;
}

/** `GET /logs/facets`: logs per value of one field under the other conditions. */
export interface LogFacets {
  field: string;
  values: { value: string; label: string; count: number }[] | null;
  has_more: boolean;
}

/** `GET /logs/fields`: the attribute keys seen in the project's logs. */
export interface LogFields {
  fields: { field: string; type: "string" | "number"; seen: number; last_seen: string }[] | null;
}

/** The dashboard surfaces a saved view belongs to. */
export type SavedViewSurface = "explore" | "endpoints" | "errors" | "performance" | "consumers" | "apps" | "logs" | "traces" | "dependencies";

/** A saved view (`/projects/{project}/views`): a named filter state of one surface, private or shared. */
export interface SavedView {
  id: string;
  name: string;
  surface: SavedViewSurface;
  /** The surface's filter state as the UI saved it; the server stores it as is. */
  filter: Record<string, unknown> | null;
  shared: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** One pattern of `GET /logs/patterns`. */
export interface LogPattern {
  pattern: string;
  /** True when the pattern is the template the SDK sent. */
  templated: boolean;
  count: number;
  warnings: number;
  errors: number;
  first_seen: string;
  last_seen: string;
  sample_id: string;
  sample_message: string;
  sample_level: LogLevel;
}

/** `GET /logs/patterns`: the filtered logs grouped by what wrote them. */
export interface LogPatterns {
  patterns: LogPattern[] | null;
  total: number;
}

/** What every logs read takes: the range, a narrower window, an app, a text search and conditions. */
export interface LogsFilter {
  range?: QueryRange;
  env?: string;
  from?: string;
  to?: string;
  app?: string;
  /** Case-insensitive text in the message, the template or an attribute value. */
  q?: string;
  /** `field:op:value` conditions (level:gte:warning, logger:eq:orders, attr.tenant:eq:acme, ...). */
  filter?: readonly string[];
}

/** The fields `GET /requests/facets` counts (#1052). */
export type RequestFacetField =
  | "status"
  | "method"
  | "app"
  | "env"
  | "path"
  | "consumer"
  | "consumer_group"
  | "release"
  | "commit"
  | "ip"
  // An extracted field: body.<path>, response.<path> or query.<name>.
  | `${"body" | "response" | "query"}${"." | "[]"}${string}`;

/** One field of `GET /requests/fields`: a searchable field seen in the project's requests (last 30 days). */
export interface RequestField {
  /** As a filter condition names it: `body.customer.id`, `response.items[].sku`, `query.page`. */
  field: string;
  /** `number` when every value seen was a number. */
  type: "string" | "number";
  seen: number;
  last_seen: string;
}

/** `GET /requests/facets` (#1052): requests per value of one field, most first. */
export interface RequestFacets {
  field: RequestFacetField;
  values: { value: string; label: string; count: number }[] | null;
  /** Whether values follow this page (read them with `offset`). */
  has_more?: boolean;
}

/** One bucket of `GET /requests/timeline` (#587), oldest first. */
export interface RequestTimelineBucket {
  ts: string;
  requests: number;
  /** Status below 400. */
  successful: number;
  client_errors: number;
  server_errors: number;
}

/** `GET /requests/timeline` (#587): the filtered request log counted per bucket by status class. */
export interface RequestTimeline {
  from: string;
  to: string;
  bucket_seconds: number;
  buckets: RequestTimelineBucket[] | null;
}

/** `GET /traffic/summary`. */
export interface TrafficSummary {
  range: string;
  from: string;
  to: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  /** Requests / minutes of the active span (the range, or since the first data when shorter). */
  requests_per_minute: number;
  /** Requests in the last full minute. */
  current_per_minute?: number;
  /** Apdex from 0 to 1 against each endpoint's latency threshold (else its app's, else 500 ms); null without requests. */
  apdex?: number | null;
  /** The same totals over the window just before the range (#1000); absent when it had no requests. */
  previous?: TrafficSummaryTotals;
}

/** `GET /traffic/summary` → previous: the totals of the window before the range. */
export interface TrafficSummaryTotals {
  from: string;
  to: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  apdex: number | null;
}

/** One row of `GET /traffic/endpoints`: one per app, method and path (#974). */
export interface EndpointTraffic {
  /** The app that serves the endpoint; a path several apps serve is one row per app. */
  app_id: string;
  method: string;
  path: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  /** Sum of the range's response times in ms (requests × average, #1001): where the API spends its time. */
  total_time_ms?: number;
  /** Apdex from 0 to 1 against the endpoint's latency threshold; null without requests. */
  apdex?: number | null;
  /**
   * A route an app declared (`POST /v1/metadata`) without traffic in the range: its counts are zero
   * and the API lists it after the endpoints with traffic.
   */
  discovered_only?: boolean;
}

/** One bucket of `GET /traffic/timeseries`, oldest first. */
export interface TrafficPoint {
  ts: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  p95_ms: number;
}

/** `GET /traffic/timeseries`. */
export interface TrafficTimeseries {
  range: string;
  bucket_seconds: number;
  points: TrafficPoint[] | null;
}

/** The scope of the traffic reads: a range ending now and an environment (empty or absent means all). */
export interface TrafficQuery {
  range?: QueryRange;
  env?: string;
  /** An app's id: the reads of that app only (#591, #974); absent means every app. */
  app?: string;
  /** The Traffic filter bar's method and route template; absent means all. */
  method?: string;
  path?: string;
  /** A custom window (RFC 3339, both or neither), replacing the range's. */
  from?: string;
  to?: string;
  /** One consumer's requests (read from the raw requests); absent means every consumer. */
  consumer?: string;
  /** Status classes and codes, comma-separated (read from the raw requests); absent means all. */
  status?: string;
}

/** Traffic on one side of a deploy in `GET /deploys/changes`; rates and p95 are 0 without requests. */
export interface DeploySide {
  requests: number;
  error_rate: number;
  p95_ms: number;
}

/** One deploy of `GET /deploys/changes` (#597), newest first. */
export interface DeployChange {
  /** A stable hash of the deploy's report: `GET /deploys/{id}`. */
  id: string;
  deployed_at: string;
  release: string;
  commit: string;
  environment: string;
  url: string;
  /** The deployed app's id; empty for a project-wide deploy. */
  app_id: string;
  /** The hour before the deploy's minute. */
  before: DeploySide;
  /** The hour after the deploy's minute; the minute itself is in neither side. */
  after: DeploySide;
  /** The after window is still open: it covers less than an hour so far. */
  after_partial: boolean;
}

/** `GET /deploys/changes`. */
export interface DeployChanges {
  window_minutes: number;
  /** Deploys matching env and app on every page. */
  total: number;
  deploys: DeployChange[] | null;
}

/** The scope and page of `GET /deploys/changes`. */
export interface DeployChangesQuery {
  range?: QueryRange;
  limit?: number;
  offset?: number;
  env?: string;
  /** An app's id; absent means every app, project-wide deploys included. */
  app?: string;
}

/** The previous or next deploy of the same app and environment. */
export interface DeployRef {
  id: string;
  release: string;
  deployed_at: string;
}

/** One minute around a deploy in `GET /deploys/{id}`. */
export interface DeployPoint {
  ts: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  p95_ms: number;
}

/** `GET /deploys/{id}`: one deploy, its windows, the minutes around it and its neighbours. */
export interface DeployDetail {
  deploy: DeployChange & { received_at: string };
  window_minutes: number;
  before_from: string;
  /** The deploy's own minute: in the series, in neither side. */
  deploy_minute: string;
  after_from: string;
  after_to: string;
  /** Minutes the after window covers so far. */
  after_minutes: number;
  previous?: DeployRef;
  next?: DeployRef;
  series: DeployPoint[] | null;
}

/** One side of an endpoint in `GET /deploys/{id}/comparison`. */
export interface DeploySplitSide extends DeploySide {
  client_errors: number;
  server_errors: number;
}

export interface DeployEndpoint {
  method: string;
  path: string;
  /** compared: traffic on both sides; new: only after; gone: only before. */
  change: "compared" | "new" | "gone";
  before: DeploySplitSide;
  after: DeploySplitSide;
}

export interface DeployStatusCount {
  status_code: number;
  before: number;
  after: number;
  new: boolean;
}

export interface DeployException {
  /** Group key: hash of the exception type and the top in-app frame (else the message with ids replaced). */
  fingerprint: string;
  exception_type: string;
  /** Message of the latest occurrence. */
  message: string;
  /** Top in-app frame, line number left out; empty when none was found. */
  top_frame: string;
  before: number;
  after: number;
  new: boolean;
  method: string;
  path: string;
}

export interface DeployConsumer {
  consumer_id: string;
  consumer_name: string;
  before_requests: number;
  before_errors: number;
  after_requests: number;
  after_errors: number;
}

/** `GET /deploys/{id}/comparison`: what changed with a deploy. */
export interface DeployComparison {
  endpoints: DeployEndpoint[] | null;
  statuses: DeployStatusCount[] | null;
  exceptions: DeployException[] | null;
  consumers: DeployConsumer[] | null;
  consumers_affected: number;
}

// Releases (ADR 0026): a version of an app found in its data, with a state per environment, its
// health against the previous release, deploys, commits and issues. Shapes as in
// internal/analytics/query/releases.go.

/** The ranges the release reads take. */
export type ReleaseRange = "1h" | "6h" | "24h" | "7d" | "30d";
export type ReleaseStage = "low_adoption" | "adopted" | "replaced";
export type ReleaseHealth = "unknown" | "healthy" | "watch" | "faulty";
export type ReleaseOrdering = "time" | "semver";

/** A release in one environment. */
export interface ReleaseEnvironment {
  name: string;
  first_seen: string;
  last_seen: string;
  /** The first deploy reported there; null when none was. */
  first_deploy_at: string | null;
  stage: ReleaseStage;
  /** 0..1: its share of the app's requests there over the last 15 minutes. */
  adoption: number;
  adopted_at: string | null;
  replaced_at: string | null;
  health: ReleaseHealth;
  checked_at: string | null;
  /** The Incident the bad-release check opened for it. */
  incident_id: string | null;
}

/** Error rates over a window; every rate is 0..1, and 0 without requests. */
export interface ReleaseRates {
  requests: number;
  error_free_rate: number;
  client_error_rate: number;
  server_error_rate: number;
}

/** A release as every release read returns it. */
export interface ReleaseSummary {
  id: string;
  app_id: string | null;
  version: string;
  semver: boolean;
  commit: string;
  previous_commit: string;
  commit_count: number;
  url: string;
  source: "sdk" | "deploy" | "api";
  first_seen: string;
  last_seen: string;
  environments: ReleaseEnvironment[] | null;
}

/** A row's numbers in `GET /releases`, over the list's range and in its environment (else every one). */
export interface ReleaseListMetrics extends ReleaseRates {
  /** 0 without requests. */
  p95_ms: number;
  /** Issues first seen in the release. */
  new_issues: number;
  /** Deploys of the release; not limited to the range. */
  deploy_count: number;
}

/** One row of `GET /releases`: the release with its numbers over the list's range. */
export interface ReleaseListItem extends ReleaseSummary {
  metrics: ReleaseListMetrics;
}

/** `GET /releases`. */
export interface ReleaseList {
  releases: ReleaseListItem[] | null;
  next_cursor: string;
}

/** The scope of `GET /releases`. */
export interface ReleaseListQuery {
  app?: string;
  environment?: string;
  q?: string;
  stage?: ReleaseStage;
  sort?: "first_seen" | "version";
  range?: ReleaseRange;
  cursor?: string;
  limit?: number;
}

/** A release's health over a window of its traffic. */
export interface ReleaseMetrics extends ReleaseRates {
  p95_ms: number;
  consumers: number;
  exceptions: number;
  new_issues: number;
}

/** A window of a release's traffic and its metrics. */
export interface ReleaseWindow {
  from: string;
  to: string;
  metrics: ReleaseMetrics;
}

/** `GET /releases/{id}`. */
export interface ReleaseDetail {
  release: ReleaseSummary;
  ordering: ReleaseOrdering;
  /** The environment the metrics cover; empty when the release was seen in none. */
  environment: string;
  range: ReleaseRange;
  current: ReleaseWindow | null;
  previous: (ReleaseWindow & { id: string; version: string }) | null;
}

/** One bucket of `GET /releases/{id}/series`. */
export interface ReleasePoint {
  ts: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  p95_ms: number;
  /** 0..1: the release's share of the app's requests in the environment. */
  share: number;
}

/** `GET /releases/{id}/series`: the range ending now, zero-filled. */
export interface ReleaseSeries {
  environment: string;
  range: ReleaseRange;
  from: string;
  to: string;
  bucket_seconds: number;
  points: ReleasePoint[] | null;
}

/** One side of an endpoint in `GET /releases/{id}/endpoints`. */
export interface ReleaseEndpointSide {
  requests: number;
  error_rate: number;
  p95_ms: number;
  client_errors: number;
  server_errors: number;
}

/** One endpoint compared with the previous release. */
export interface ReleaseEndpoint {
  method: string;
  path: string;
  change: "compared" | "new" | "gone";
  before: ReleaseEndpointSide;
  after: ReleaseEndpointSide;
}

/** `GET /releases/{id}/endpoints`. */
export interface ReleaseEndpoints {
  environment: string;
  previous: { id: string; version: string } | null;
  endpoints: ReleaseEndpoint[] | null;
}

/** One deploy of a release. */
export interface ReleaseDeploy {
  id: string;
  deployed_at: string;
  environment: string;
  commit: string;
  url: string;
  received_at: string;
}

/** A file one commit changed: A added, M modified, D deleted, R renamed. */
export interface ReleaseCommitFile {
  path: string;
  change: "A" | "M" | "D" | "R";
}

/** One commit of a release, as CI sent it. */
export interface ReleaseCommit {
  sha: string;
  /** Order CI sent it in; 0 is the head. */
  position: number;
  repository: string;
  message: string;
  author_name: string;
  author_email: string;
  committed_at: string | null;
  files: ReleaseCommitFile[] | null;
}

/** `GET /releases/{id}/commits`. */
export interface ReleaseCommits {
  total: number;
  commits: ReleaseCommit[] | null;
  next_cursor: string;
}

/** Which issues of a release `GET /releases/{id}/issues` lists. */
export type ReleaseIssueKind = "new" | "regressed" | "resolved" | "all";

/** One issue of a release. */
export interface ReleaseIssue {
  id: string;
  title: string;
  culprit: string;
  source: string;
  status: string;
  regressed: boolean;
  first_seen: string;
  last_seen: string;
  /** The release of its first occurrence that named one; null when none did. */
  first_release: string | null;
  last_release: string | null;
  /** Occurrences in this release (in the environment when set). */
  occurrences: number;
  /** Distinct consumers it hit, when the API counts them. */
  consumers?: number;
  /** Release id of each version above that is a release of the Issue's app, by version. */
  release_ids?: Record<string, string>;
}

/** `GET /releases/{id}/issues`. */
export interface ReleaseIssues {
  counts: Record<ReleaseIssueKind, number>;
  issues: ReleaseIssue[] | null;
  next_cursor?: string;
}

// Alerts (#609): threshold rules, notification channels, events and the incidents feed. -----

/** What an alert rule aggregates over its window. */
export type AlertMetric =
  | "traffic"
  | "errors"
  | "error_rate"
  | "server_errors"
  | "server_error_rate"
  | "client_errors"
  | "client_error_rate"
  | "p50"
  | "p75"
  | "p95"
  | "apdex"
  | "unique_consumers"
  | "cpu_pct_of_limit"
  | "memory_pct_of_limit"
  | "cpu_throttled_ratio"
  | "event_loop_p99_ms"
  | "gc_pause_pct"
  | "oom_kills"
  | "restarts"
  | "dependency_p95"
  | "dependency_error_rate"
  | "db_time_per_request"
  | "log_errors"
  | "log_warnings";
/** How the value compares to the threshold for the rule to breach. */
export type AlertCondition = "gt" | "gte" | "lt" | "lte";
/** Where a rule stands after its latest evaluation. */
export type AlertStatus = "ok" | "pending" | "triggered" | "resolving";

/** The optional filters of a rule: one consumer, one consumer group, one endpoint. */
export interface AlertFilters {
  consumer?: string;
  /** A consumer group by name, as the SDK reports it (`consumer_group` on a request). */
  group?: string;
  /** "METHOD /route/{template}", or "/route/{template}" for every method. */
  endpoint?: string;
}

/** A rule's latest evaluation. */
export interface AlertRuleState {
  status: AlertStatus;
  since: string;
  evaluated_at: string;
  /** Null when the window had no data. */
  value: number | null;
  breached: boolean;
}

/** An alert rule as `GET /projects/{slug}/alerts/rules` lists it. */
export interface AlertRule {
  id: string;
  app_id: string;
  environment: string;
  name: string;
  description: string;
  metric: AlertMetric;
  condition: AlertCondition;
  threshold: number;
  window_s: number;
  /** Null when `cron` is set. */
  every_s: number | null;
  /** Five cron fields (UTC); null when `every_s` is set. */
  cron: string | null;
  notify_after_s: number;
  resolve_after_s: number;
  filters: AlertFilters;
  channel_ids: string[] | null;
  enabled: boolean;
  /** Omitted before the first evaluation. */
  state?: AlertRuleState;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** The editable part of a rule (`PUT`); exactly one of `every_s` and `cron`. */
export interface AlertRuleBody {
  environment: string;
  name: string;
  description?: string;
  metric: AlertMetric;
  condition: AlertCondition;
  threshold: number;
  window_s: number;
  every_s?: number;
  cron?: string;
  notify_after_s?: number;
  resolve_after_s?: number;
  filters?: AlertFilters;
  channel_ids?: string[];
  enabled?: boolean;
}

/** `POST /projects/{slug}/alerts/rules`: the app never changes afterwards. */
export interface CreateAlertRuleBody extends AlertRuleBody {
  app_id: string;
}

export type ChannelType = "email" | "slack" | "teams" | "webhook";

/** A notification channel; its config is write-only and never returned. */
export interface NotificationChannel {
  id: string;
  type: ChannelType;
  name: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// The same lists detector-actions.ts checks input against; kept here so this client needs no app file.
export type DetectorKey = "error_burn" | "client_error_burst" | "latency_regression" | "new_issue" | "issue_escalation" | "traffic_drop" | "release";
export type Sensitivity = "low" | "medium" | "high";

/** An app's own setting of a Detector; null follows the project's. */
export interface DetectorAppOverride {
  app_id: string;
  app: string;
  enabled: boolean | null;
  sensitivity: Sensitivity | null;
}

/** A built-in Detector and whether the project has it on. */
export interface DetectorSetting {
  key: DetectorKey;
  name: string;
  description: string;
  enabled: boolean;
  /** Medium until changed; only Detectors with `has_sensitivity` use it. */
  sensitivity?: Sensitivity;
  has_sensitivity?: boolean;
  apps?: DetectorAppOverride[] | null;
}

/** Keeps an app, an endpoint or a status code out of one Detector. */
export interface DetectorExclusion {
  id: string;
  detector: DetectorKey;
  kind: "app" | "endpoint" | "status_code";
  app_id: string | null;
  app: string | null;
  value: string;
  created_at: string;
}

/** Silences a Detector or an Alert rule from `starts_at` to `ends_at`. */
export interface Mute {
  id: string;
  detector: DetectorKey | null;
  rule_id: string | null;
  app_id: string | null;
  app: string | null;
  endpoint: string | null;
  starts_at: string;
  ends_at: string;
  active: boolean;
}

export interface CreateMuteBody {
  detector?: DetectorKey;
  rule_id?: string;
  app_id?: string;
  endpoint?: string;
  starts_at?: string;
  ends_at?: string;
  duration_minutes?: number;
}

/** An app environment in its Learning period: Baseline Detectors wait until `until`. */
export interface LearningApp {
  app: string;
  environment: string;
  until: string;
}

/** `GET /projects/{slug}/detectors`. */
export interface DetectorList {
  detectors: DetectorSetting[] | null;
  learning: LearningApp[] | null;
  apps?: { id: string; name: string }[] | null;
  exclusions?: DetectorExclusion[] | null;
  mutes?: Mute[] | null;
  /** The project's Alert rules, which a Mute can name; read next to the Detectors. */
  rules?: { id: string; name: string }[];
}

/** A channel config: email `{addresses}`, Slack and Teams `{webhook_url}`, webhook `{url, secret}`. */
export type ChannelConfig = { addresses: string[] } | { webhook_url: string } | { url: string; secret: string };

/** One incident of a rule. */
export interface AlertEvent {
  id: string;
  rule_id: string;
  rule_name: string;
  app_id: string;
  environment: string;
  metric: AlertMetric;
  state: "triggered" | "resolved";
  /** The metric value that triggered the event. */
  value: number;
  started_at: string;
  ended_at: string | null;
  notified_at: string | null;
}

export type IncidentState = "open" | "acknowledged" | "resolved";
export type IncidentSeverity = "critical" | "high" | "medium" | "low";

/** An Incident in `GET /projects/{slug}/incidents`: what a person responds to, grouping Alerts. */
export interface IncidentSummary {
  id: string;
  /** The number in the project: 42 for INC-42. */
  ref: number;
  reference: string;
  title: string;
  state: IncidentState;
  severity: IncidentSeverity;
  environment: string;
  apps: { id: string; name: string }[] | null;
  started_at: string;
  resolved_at: string | null;
  /** Opened while a Mute covered its Alert: recorded, nothing sent. */
  muted?: boolean;
  /** The cached Impact summary; null until first computed. */
  impact?: ImpactSummary | null;
  /** When an Alert last joined the Incident or changed in it. */
  last_alert_at?: string;
  /** How many times the Incident reopened. */
  reopen_count?: number;
  /** The one project member the Incident is assigned to. */
  assignee?: { user_id: string; name: string } | null;
}

/** What an Incident caches of its Impact: refreshed every 5 minutes while open, final once resolved. */
export interface ImpactSummary {
  affected_consumers: number;
  /** 0..1 of the failures that came from Anonymous traffic. */
  anonymous_share: number;
  endpoint_count: number;
  /** 0..1: the highest share of one minute's requests that failed. */
  peak_failing_share: number;
}

/** A Consumer that received at least one failed or degraded response. */
export interface AffectedConsumer {
  id: string;
  name: string;
  group: string;
  requests: number;
  failures: number;
  first_at: string;
  last_at: string;
}

/** Requests that carry no Consumer, counted as one bucket. */
export interface AnonymousTraffic {
  requests: number;
  failures: number;
  /** 0..1 of all the failures. */
  share: number;
}

export interface AffectedEndpoint {
  method: string;
  path: string;
  requests: number;
  failures: number;
  failing_share: number;
  p95_ms: number;
}

/** `GET /projects/{slug}/incidents/{ref}/impact`: who and what the Incident hurt. */
export interface IncidentImpact {
  consumers: AffectedConsumer[] | null;
  anonymous: AnonymousTraffic;
  endpoints: AffectedEndpoint[] | null;
  peak_failing_share: number;
}

export type BreakdownDimensionKey = "endpoint" | "status" | "message" | "consumer" | "group" | "release" | "instance";

export interface BreakdownValue {
  value: string;
  label: string;
  failures: number;
  /** The fraction, 0 to 1, of the Incident's failures that had the value. */
  failure_share: number;
  /** The fraction, 0 to 1, of Baseline traffic that had it. */
  traffic_share: number;
  /** failure_share over traffic_share; above 1 is over-represented. */
  lift: number;
  highlighted: boolean;
  /** A response message value also names what marks it server-caused. */
  app_id?: string;
  fingerprint?: string;
  status_code?: number;
  server_caused?: "suggested" | "confirmed" | "rejected";
}

/** `GET /projects/{slug}/incidents/{ref}/breakdowns`: what changed, ranked per dimension; not computed until the first 5-minute refresh. */
export interface IncidentBreakdowns {
  computed: boolean;
  dimensions: { dimension: BreakdownDimensionKey; values: BreakdownValue[] | null }[] | null;
}

/** A request an Incident keeps as Evidence, redacted with the policy current at capture. */
export interface EvidenceRequest {
  timestamp: string;
  app_id: string;
  method: string;
  path: string;
  raw_path: string;
  status_code: number;
  response_time_ms: number;
  consumer_id: string;
  release: string;
  instance: string;
  request_headers: string;
  request_payload: string;
  response_headers: string;
  response_payload: string;
  trace_id: string;
  span_id: string;
}

/** A span of a sample's trace. */
export interface EvidenceSpan {
  span_id: string;
  parent_span_id: string;
  name: string;
  kind: string;
  service_name: string;
  start: string;
  duration_ms: number;
  status: string;
  status_code: number;
  status_message: string;
  attributes: Record<string, string> | null;
  events: TraceSpanEvent[] | null;
}

export type EvidenceRole = "first" | "latest" | "worst";

export interface EvidenceSample {
  role: EvidenceRole;
  request: EvidenceRequest;
  trace: EvidenceSpan[] | null;
}

/** One minute of the metric curve; failures are the 4xx and 5xx responses. */
export interface CurvePoint {
  t: string;
  requests: number;
  failures: number;
  p95_ms: number;
}

export interface CurveWindow {
  around: "start" | "end" | "incident";
  from: string;
  to: string;
  points: CurvePoint[] | null;
}

export interface AlertBand {
  alert_id: string;
  name: string;
  start: string;
  /** Null while the Alert fires. */
  end: string | null;
}

export interface EvidenceIssue {
  id: string;
  app_id: string;
  title: string;
  fingerprint: string;
  source: string;
  status: string;
}

/** `GET /projects/{slug}/incidents/{ref}/evidence`: one version of what explains an Incident, whole. */
export interface IncidentEvidence {
  captured: boolean;
  version: number;
  versions: number[] | null;
  schema_version: number;
  captured_at: string;
  /** True once the Incident resolved: a frozen version never changes. */
  frozen: boolean;
  redaction_version: string;
  window: { start: string; end: string };
  breakdowns: { dimensions: { dimension: BreakdownDimensionKey; values: BreakdownValue[] | null }[] | null };
  samples: EvidenceSample[] | null;
  curve: { resolution_s: number; windows: CurveWindow[] | null; alert_bands: AlertBand[] | null };
  affected_consumers: { consumers: AffectedConsumer[] | null; count: number; anonymous: AnonymousTraffic };
  issues: EvidenceIssue[] | null;
  /** True when the bundle was cut to fit its size cap. */
  truncated: boolean;
}

/** `GET /projects/{slug}/incidents`: unresolved first, then by Severity, then newest first. */
export interface IncidentList {
  incidents: IncidentSummary[] | null;
  next_cursor: string;
  /** True while APILens's own ingest is rejecting records or lagging for the project: Traffic drop and uptime Alerts are held back. */
  ingest_degraded: boolean;
}

/** One source's breach inside an Incident. */
export interface IncidentAlert {
  id: string;
  /** The rule or health check, or for an uptime monitor the app; null once a rule is deleted. */
  source: { kind: "rule" | "health_check" | "uptime" | "detector"; id: string | null; detector?: string | null; name: string };
  scope: { app_id: string | null; environment: string; endpoint?: string | null };
  state: "triggered" | "resolved";
  value: number;
  /** What a Detector judged the value against; null for a rule. */
  baseline?: number | null;
  started_at: string;
  ended_at: string | null;
}

export type TimelineKind =
  | "opened"
  | "alert_joined"
  | "alert_resolved"
  | "resolved"
  | "acknowledged"
  | "reopened"
  | "assigned"
  | "commented"
  | "title_edited"
  | "cause_changed"
  | "severity_changed"
  | "link_added"
  | "link_removed"
  | "notification_sent"
  | "notification_failed"
  | "not_notified"
  | "mute_active"
  | "release_faulty"
  | "release_recovered";

/** A URL pasted onto an Incident or an Issue (ticket 24). The remote and sync fields stay null until automatic sync exists. */
export interface ExternalLink {
  id: string;
  provider: "github" | "generic";
  /** `owner/repo#number` for a GitHub link; empty for a generic one. */
  external_id: string;
  url: string;
  title: string;
  remote_state: string | null;
  remote_state_reason: string | null;
  sync_state: string | null;
  last_synced_at: string | null;
  created_at: string;
}

export interface TimelineEntry {
  id: number;
  at: string;
  kind: TimelineKind;
  actor: { kind: "user" | "system" | "detector" | "rule" | "health_check" | "uptime"; user_id: string | null; label: string };
  payload: Record<string, unknown>;
}

/** An Issue that explains an Incident; `share` is the part of the failures it is behind, null for a Cause a person chose. */
export interface IncidentIssue {
  id: string;
  app_id: string;
  fingerprint: string;
  title: string;
  source: "exception" | "response";
  status_code: number | null;
  share: number | null;
}

/** The Issue behind at least half of an Incident's failures, or the one a person chose. */
export interface IncidentCause extends IncidentIssue {
  edited: boolean;
}

/** One signal behind the bad-release check's verdict (ADR 0026). `before`/`after` are a rate (0..1), events or ms, as `unit` says. */
export interface ReleaseHealthReason {
  kind: "server_errors" | "new_exception" | "endpoint" | "latency";
  /** The signal in plain words, e.g. `5xx rate 0.1% → 4.2%`. */
  text: string;
  /** The rule that fired, e.g. `up 1+ pt and doubled`. */
  rule: string;
  /** Null for a new exception (it had none before). */
  before: number | null;
  after: number;
  unit: "rate" | "events" | "ms";
  endpoint?: string;
  fingerprint?: string;
  title?: string;
}

/** The release an Incident is blamed on, with what the bad-release check found. */
export interface IncidentRelease {
  id: string;
  version: string;
  app_id: string | null;
  environment: string;
  first_seen: string;
  first_deploy_at: string | null;
  /** Whole minutes from its first deploy (else first seen) to the Incident's start. */
  minutes_after: number;
  previous: { id: string; version: string } | null;
  /** The requests each side was compared over. */
  requests: number;
  reasons: ReleaseHealthReason[] | null;
  checked_at: string | null;
}

/** `GET /projects/{slug}/incidents/{ref}`: the Incident with its Alerts and Timeline, oldest first. */
export interface IncidentDetail extends IncidentSummary {
  /** The Issue that explains the Incident, or null when none does. */
  cause: IncidentCause | null;
  /** The Issues behind 10 to 50% of the failures, the largest share first. */
  related_issues: IncidentIssue[] | null;
  /** The suspect commit of the Cause Issue; null without one. Absent from older servers. */
  suspect?: Suspect | null;
  /** The one project member the Incident is assigned to. */
  assignee: { user_id: string; name: string } | null;
  /** How many times the Incident reopened. */
  reopen_count: number;
  /** The earlier Incident with the same cause that this one is a Recurrence of. */
  recurrence_of: IncidentLink | null;
  /** The later Incidents that are Recurrences of this one, oldest first. */
  recurrences: IncidentLink[] | null;
  alerts: IncidentAlert[] | null;
  timeline: TimelineEntry[] | null;
  links: ExternalLink[] | null;
  /** The release the Incident is blamed on; null unless the bad-release check opened or joined it. Absent from older servers. */
  release?: IncidentRelease | null;
}

/** Another Incident of the project, as a link. */
export interface IncidentLink {
  id: string;
  ref: number;
  reference: string;
}

/** Requests split by status class, as the consumers operations report them. */
export interface StatusSplit {
  requests: number;
  /** Status below 400. */
  successful: number;
  client_errors: number;
  server_errors: number;
}

/** Unique consumers in a period, split by whether they were first seen in it. */
export interface ConsumerCounts {
  consumers: number;
  new: number;
  returning: number;
}

/** One consumer (a user of the customer's API) of `GET /consumers` (#580). */
export interface ConsumerRow extends StatusSplit {
  consumer_id: string;
  consumer_name: string;
  /** The latest non-empty group the SDK reported for the consumer in the range; "" when none. */
  consumer_group: string;
  first_seen: string;
  last_seen: string;
  /** First seen within the range. */
  new: boolean;
  /** Requests per bucket of the range, oldest first. */
  sparkline: number[] | null;
  /** With `deps`: its requests in the range that carry a dependency summary. */
  summary_requests?: number;
  /** With `deps`: database time per request, in ms, over the requests that carry a summary; absent when none does. */
  db_ms_per_request?: number;
  /** With `deps`: outbound HTTP time per request, in ms, over the requests that carry a summary; absent when none does. */
  http_ms_per_request?: number;
}

export type ConsumerSortKey = "requests" | "errors" | "last_seen";
/** The orders of `GET /consumers`: the shared ones, and database or outbound HTTP time per request. */
export type ConsumerListSortKey = ConsumerSortKey | "db_ms" | "http_ms";

/** `GET /consumers`: one page of consumers, plus the range's unique consumers. */
export interface ConsumersList {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  summary: ConsumerCounts;
  /** Requests of identified consumers in the range (group applied, search not). */
  totals: StatusSplit;
  /** Unique consumers per bucket; new means first seen within that bucket. */
  points: (ConsumerCounts & { ts: string })[] | null;
  /** Consumers matching group and search, across all pages. */
  total: number;
  consumers: ConsumerRow[] | null;
}

/** One of the endpoints a consumer called most. */
export interface ConsumerEndpoint extends StatusSplit {
  method: string;
  path: string;
}

/** `GET /consumers/{consumer_id}`. */
export interface ConsumerDetail {
  consumer_id: string;
  consumer_name: string;
  consumer_group: string;
  first_seen: string;
  last_seen: string;
  new: boolean;
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  summary: StatusSplit & { requests_per_minute: number };
  points: (StatusSplit & { ts: string })[] | null;
  top_endpoints: ConsumerEndpoint[] | null;
  /** One page (limit, offset); the total is summary.requests. */
  recent_requests: RequestRow[] | null;
  /** One page (limit, offset); the total is the 4xx plus 5xx count. */
  recent_errors: RequestRow[] | null;
}

/** One client IP and user agent pair of `GET /anonymous-callers` (#989), as stored with its requests. */
export interface AnonymousCaller extends StatusSplit {
  /** Empty when not captured. */
  ip_address: string;
  /** Empty when not captured. */
  user_agent: string;
  last_seen: string;
}

/** `GET /anonymous-callers`: the range's requests without a consumer, and their top callers. */
export interface AnonymousCallers {
  range: string;
  from: string;
  to: string;
  totals: StatusSplit;
  callers: AnonymousCaller[] | null;
}

/** An Issue's occurrences in one environment (`GET /issues`). */
export interface IssueEnvironment {
  name: string;
  /** Since the Issue was first seen. */
  occurrences: number;
  range_occurrences: number;
  first_seen: string;
  last_seen: string;
}

/** One Issue of `GET /issues`: exceptions grouped by Fingerprint, one per app across environments. */
export interface IssueSummary {
  id: string;
  app_id: string;
  app: string;
  app_name: string;
  /** A performance Issue is a pattern found in stored traces (ADR 0018); it never raises an Alert. */
  source: "exception" | "response" | "performance";
  /** A performance Issue: the detector that found it. Absent for the other kinds and from older servers. */
  detector?: PerformanceDetector;
  title: string;
  culprit: string;
  fingerprint: string;
  fingerprint_version: number;
  status: "unresolved" | "resolved" | "ignored";
  first_seen: string;
  last_seen: string;
  /** In the range (and environment). */
  occurrences: number;
  affected_consumers: number;
  /** Occurrences per bucket of the response's `buckets`. */
  series: number[];
  environments: IssueEnvironment[];
  /** Resolved, then seen again; cleared by the next triage action. */
  regressed: boolean;
  regressed_at?: string;
  resolved_at?: string;
  /** A person's name or email, or "system" for the 14-day auto-resolve. */
  resolved_by?: string;
  ignored_at?: string;
  ignored_by?: string;
  /** A response Issue: the status code its responses carry. */
  status_code?: number;
  /** A 4xx response Issue: suggested by keywords until a person confirms or rejects it. */
  server_caused?: "suggested" | "confirmed" | "rejected";
  /** A response Issue: one redacted example of the raw response message. */
  example?: string;
  /** The release of the Issue's first occurrence that named one; null when none did. Absent from older servers. */
  first_release?: string | null;
  /** The latest release, in the project's release ordering, it occurred in. */
  last_release?: string | null;
  /** How a resolved Issue was resolved, which decides what brings it back; `none` while not resolved. */
  resolution?: "none" | "now" | "next_release" | "in_release" | "in_commit";
  /** next_release: the latest release when resolved. in_release: the release named. in_commit: the first release holding the commit. */
  resolved_in_release?: string | null;
  resolved_in_commit?: string | null;
  /** The release whose occurrence brought it back, while regressed. */
  regressed_in_release?: string | null;
  /** Release id of each version above that is a release of the Issue's app, by version: links to the release. */
  release_ids?: Record<string, string>;
}

/** What a performance detector looks for in a stored trace (ADR 0018). */
export type PerformanceDetector = "n_plus_one_query" | "slow_query" | "repeated_http_call";

/** One finding of a performance Issue: a stored trace the pattern was found in. */
export interface PerformanceEvidence {
  /** Start of the offender span. */
  timestamp: string;
  environment: string;
  trace_id: string;
  /** The offender span: the first call of a repeated group, or the slow query. */
  span_id: string;
  parent_span_id: string;
  calls: number;
  total_ms: number;
  max_ms: number;
  /** The normalised statement of a query, or the method and URL shape of an outbound call. */
  subject: string;
  dep_system: string;
  dep_target: string;
  root_method: string;
  root_path: string;
  consumer_id: string;
}

/** One performance finding in a trace (`GET /traces/{trace_id}`), on its offender span. */
export interface TracePerformanceFinding {
  detector: PerformanceDetector;
  /** Empty until the Issue is created, about a minute after the finding. */
  issue_id: string;
  span_id: string;
  parent_span_id: string;
  calls: number;
  total_ms: number;
  subject: string;
}

/** `GET /issues`. */
export interface IssueList {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  buckets: string[];
  issues: IssueSummary[];
}

/** One occurrence of an Issue: its stack trace and the request that raised it. */
export interface IssueSample {
  timestamp: string;
  environment: string;
  message: string;
  stack_trace: string;
  trace_id: string;
  release: string;
  request: { method: string; path: string; status_code: number; consumer_id: string };
  /** Id of that request for `GET /requests/{id}`; empty when the request is not kept. Absent from older servers. */
  request_id?: string;
}

/** `GET /issues/{issue}`. */
/** An Incident an Issue caused (role cause) or contributed to (role related). */
export interface IssueIncident {
  id: string;
  ref: number;
  reference: string;
  title: string;
  state: IncidentState;
  severity: IncidentSeverity;
  started_at: string;
  role: "cause" | "related";
}

export interface IssueDetail extends IssueSummary {
  incidents: IssueIncident[] | null;
  from: string;
  to: string;
  bucket_seconds: number;
  buckets: string[];
  samples: IssueSample[];
  /** A performance Issue: the latest traces the pattern was found in, newest first (at most 10). Absent from older servers. */
  evidence?: PerformanceEvidence[] | null;
  links: ExternalLink[] | null;
  /** The app's latest release in the project's release ordering: what "In current release" resolves in. Absent from older servers. */
  current_release?: string | null;
  current_release_id?: string | null;
  /** The project's release ordering, which decides the next release. */
  release_ordering?: "time" | "semver";
  /** The commit most likely to have introduced an exception Issue; null when none is known. Absent from older servers. */
  suspect?: Suspect | null;
}

/** One SDK-reported group of `GET /consumer-groups`. */
export interface ConsumerGroupTraffic extends StatusSplit {
  group: string;
  consumers: number;
  last_seen: string;
  sparkline: number[] | null;
}

export type GroupSortKey = ConsumerSortKey | "consumers";

/** `GET /consumer-groups`: one page of the groups the SDK reported in the range. */
export interface ConsumerGroupsTraffic {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  total: number;
  groups: ConsumerGroupTraffic[] | null;
}

/** An app of a project, as `GET /project` lists it. */
export interface NamedApp {
  id: string;
  slug: string;
  name: string;
}

/** Where an app stands: in use, archived, merged into another, or deleted (restorable for 30 days). */
export type AppState = "active" | "archived" | "merged" | "deleted";

/** `GET /projects/{slug}/apps` item: an app with its origin and lifecycle. */
export interface ManagedApp {
  id: string;
  slug: string;
  name: string;
  state: AppState;
  /** `sdk`: created the first time an SDK sent its name; `dashboard`: created by a person. */
  created_by: "sdk" | "dashboard";
  created_by_key_id: string | null;
  created_by_key_name: string | null;
  created_at: string;
  first_seen_at: string | null;
  last_seen_at: string | null;
  archived_at: string | null;
  deleted_at: string | null;
  restorable_until: string | null;
  acknowledged_at: string | null;
  /** Created by an SDK in the last 7 days and not acknowledged yet. */
  new: boolean;
  /** Receives records that name no app; cannot be archived, merged or deleted. */
  is_default: boolean;
  merged_into: string | null;
  merged_into_slug: string | null;
}

/** Why the ingest edge rejected records for an app name. */
export type AppRejectionReason =
  | "app_create_forbidden"
  | "app_not_allowed"
  | "app_deleted"
  | "app_limit"
  | "app_rate_limit"
  | "invalid_app_name"
  | "unknown_app"
  | "environment_not_allowed";

/** One app name and reason of `GET /projects/{slug}/app-rejections`. */
export interface AppRejection {
  app: string;
  reason: AppRejectionReason;
  records: number;
  /** `YYYY-MM-DD` (UTC) of the last rejection. */
  last_day: string;
}

export interface AppRejections {
  days: number;
  /** False when the install keeps no ingest counters. */
  available: boolean;
  rejections: AppRejection[] | null;
}

/** `GET /project?project=` (query role): the project, its apps and its recent environments. */
export interface ProjectApps {
  apps: NamedApp[] | null;
  environments: string[] | null;
}

/** Whether an app's SDKs are reporting (#582): a heartbeat in the last 2 minutes, in the last hour, older, or none. */
export type AppReporting = "reporting" | "stale" | "silent" | "never";

/** One environment of `GET /apps/{id}/status`. */
export interface AppEnvironmentStatus {
  environment: string;
  status: Exclude<AppReporting, "never">;
  last_seen_at: string;
  live_instances: number;
}

/** One SDK of `GET /apps/{id}/status`, against its latest release. */
export interface AppSdk {
  name: string;
  /** Versions in use, ascending. */
  versions: string[] | null;
  /** Empty for an SDK APILens does not publish. */
  latest_version: string;
  outdated_instances: number;
}


/** One environment of an app in `GET /traffic/apps`. */
export interface AppEnvironmentReporting {
  environment: string;
  status: Exclude<AppReporting, "never">;
  last_seen_at: string;
}

/** A release an app's live instances run in one environment (`GET /traffic/apps`). */
export interface AppRunningRelease {
  environment: string;
  /** Empty when the instances sent no release. */
  release: string;
  live_instances: number;
}

/** Whether an app's SDKs are reporting, as `GET /traffic/apps` says it (get-app-status without the instances). */
export interface AppTrafficReporting {
  status: AppReporting;
  last_seen_at: string | null;
  environments: AppEnvironmentReporting[] | null;
  sdks: AppSdk[] | null;
  /** Running instances that sent a heartbeat in the last 2 minutes (absent from older servers). */
  live_instances?: number;
  releases?: AppRunningRelease[] | null;
}

/** Today's (UTC) records of an app that did not arrive: refused by the edge, dropped by its SDKs. */
export interface AppIngestToday {
  accepted: number;
  /** Refused for any reason: inbound filters and each retry of a batch included. */
  rejected: number;
  /** The part of `rejected` the project's inbound filters dropped on purpose (health checks, bots). */
  filtered?: number;
  /** `rejected` by reason, most records first; empty when the store keeps no reasons. */
  rejected_by_reason?: { reason: string; records: number }[] | null;
  sdk_dropped: number;
  /** The reason behind most drops, as the SDKs name it; empty without drops. */
  drop_reason: string;
}

/** One app of `GET /traffic/apps` (the Apps overview): its totals, the window before, a sparkline and its reporting state. */
export interface AppTraffic {
  app_id: string;
  slug: string;
  name: string;
  requests: number;
  client_errors: number;
  server_errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  requests_per_minute: number;
  apdex: number | null;
  /** Absent when the app had no requests in the window before. */
  previous?: { requests: number; client_errors: number; server_errors: number; error_rate: number; p95_ms: number };
  points: { ts: string; requests: number; client_errors: number; server_errors: number }[] | null;
  /** Absent when heartbeats could not be read. */
  reporting?: AppTrafficReporting;
  /** The worst Severity of the app's open or acknowledged Incidents; null without one. */
  open_incident_severity?: IncidentSeverity | null;
  /** Absent when the install keeps no ingest counters. */
  ingest_today?: AppIngestToday;
}

/** `GET /traffic/apps`: every active app of the project at once. */
export interface AppsTraffic {
  range: QueryRange;
  from: string;
  to: string;
  bucket_seconds: number;
  apps: AppTraffic[] | null;
}

/** `GET|PUT /apps/{id}/capture-policy` (#566): the remote capture policy of an app. */
export interface CapturePolicy {
  app_id: string;
  app: string;
  project: string;
  enabled: boolean;
  /** 0 to 1, at most 4 decimal places. */
  sample_rate: number;
  capture_headers: boolean;
  capture_request_body: boolean;
  capture_response_body: boolean;
  /** Bytes; null means the server default (`default_max_payload_bytes`). The SDK's own cap applies too. */
  max_payload_bytes: number | null;
  /** Read-only: the body cap of a policy without one (64 KiB). Absent from older servers. */
  default_max_payload_bytes?: number;
  /** Read-only: the largest `max_payload_bytes` the server accepts (operator-set, 1 MiB by default). Absent from older servers. */
  max_payload_bytes_limit?: number;
  /** Runtime resources sampling (M7); only narrows what the SDK's own config allows. */
  resources: CaptureResourcesPolicy;
  /**
   * Whether the SDKs keep the detail of slow requests that lost the sampling draw (ADR 0018). It only
   * narrows: false turns slow keeping off. Absent from older servers (read as true).
   */
  keep_slow_traces?: boolean;
  /**
   * Milliseconds from which a request is slow, 1000 to 600000; null leaves the SDK's own threshold (1 s
   * by default). It can raise that threshold, never lower it. Absent from older servers.
   */
  slow_trace_ms?: number | null;
  /** Null when the policy was never saved (the app captures everything). */
  updated_at: string | null;
  updated_by: string | null;
}

/** A collector of runtime resources a policy can switch off. */
export type ResourceCollector =
  | "process.cpu"
  | "process.memory"
  | "process.pss"
  | "container.cpu"
  | "container.memory"
  | "runtime"
  | "pools"
  | "processes";

export interface CaptureResourcesPolicy {
  enabled: boolean;
  /** 15 to 600 seconds. */
  min_interval_s: number;
  disabled_collectors: ResourceCollector[];
}

/** A PUT without `keep_slow_traces` and `slow_trace_ms` keeps the stored ones, like one without `resources`. */
export type PutCapturePolicyRequest = Pick<
  CapturePolicy,
  "enabled" | "sample_rate" | "capture_headers" | "capture_request_body" | "capture_response_body" | "max_payload_bytes" | "keep_slow_traces" | "slow_trace_ms"
>;

/** One environment of `GET /apps/{id}/metadata` (#598): what the app's SDK reported on startup. */
export interface AppEnvironmentReport {
  environment: string;
  framework: string;
  framework_version: string;
  runtime_version: string;
  sdk_version: string;
  /** The effective SDK config as reported; keys depend on the SDK. */
  config: Record<string, unknown>;
  received_at: string;
}

/** `GET /apps/{id}/metadata`. */
export interface AppReports {
  app_id: string;
  environments: AppEnvironmentReport[] | null;
}

// Ingest health (#602): the ingest edge's per-app counters (`GET /apps/{id}/ingest-stats`, #569)
// and the SDK delivery counters of `GET /apps/{id}/status` (#582). Shapes as in
// api/openapi/apilens.v1.json.

/** Records the ingest edge accepted, rejected, truncated and masked for an app. */
export interface IngestCounts {
  accepted: number;
  rejected: number;
  truncated: number;
  masked: number;
}

/** One UTC day of `IngestCounts`; `date` is `YYYY-MM-DD`. */
export interface IngestDay extends IngestCounts {
  date: string;
  /** Records the app's SDKs dropped before sending that day (#927); absent from older servers. */
  sdk_dropped?: number;
}

/** Records of one signal the app's SDKs dropped for one reason, as their heartbeats reported them (#927). */
export interface SdkDroppedRecords {
  signal: "requests" | "spans" | "logs";
  /** As the SDKs name it: `queue_full`, `retries_exhausted`, ... */
  reason: string;
  records: number;
}

/** `GET /apps/{id}/ingest-stats?days=`: oldest day first; 503 when the counter store is not configured. */
export interface AppIngestStats {
  app_id: string;
  app: string;
  days: number;
  totals: IngestCounts;
  daily: IngestDay[] | null;
  /** SDK drops over the days by signal and reason, most first (#927); absent from older servers. */
  sdk_dropped?: SdkDroppedRecords[] | null;
}

// Project usage (#790, #819): the per-app edge counters summed over a project's apps, with the
// rejections by reason, the bytes and the configured quota (`GET /projects/{slug}/usage`). Shapes
// as in api/openapi/apilens.v1.json.

/** Rejected records of one reason (`records_per_minute`, `bytes_per_day`, `invalid`, an app refusal code, `unspecified`). */
export interface RejectedRecords {
  reason: string;
  records: number;
}

/** `IngestCounts` with `rejected` split by reason, most records first. */
export interface UsageCounts extends IngestCounts {
  rejected_by_reason: RejectedRecords[] | null;
}

/** One UTC day of usage; `date` is `YYYY-MM-DD`. */
export interface UsageDay extends UsageCounts {
  date: string;
  bytes: number;
}

/** One app's usage over the period. */
export interface AppUsageTotals extends UsageCounts {
  app_id: string;
  app: string;
}

/** The ingest limits (0 = unlimited) and today's use of them. */
export interface QuotaUsage {
  records_per_minute: number;
  bytes_per_day: number;
  bytes_today: number;
  /** `bytes_today / bytes_per_day`; null when bytes are unlimited. */
  bytes_today_ratio: number | null;
  rejected_today: number;
  /** Request records stored today as base records only (spike protection); they count as accepted. */
  limited_today: number;
}

/** `GET /projects/{slug}/usage?days=`: oldest day first; 503 when the install keeps no counters. */
export interface ProjectUsage {
  project: string;
  days: number;
  totals: UsageCounts;
  bytes: number;
  daily: UsageDay[] | null;
  apps: AppUsageTotals[] | null;
  environments: { environment: string; accepted: number }[] | null;
  quota: QuotaUsage;
}

// Project settings (#805): general, danger zone (#753 D8, D9), environments (D11) and retention
// (D10). Shapes as in api/openapi/apilens.v1.json.

/** A project with every field the spec's `Project` has, as the settings operations return it. */
export interface ProjectDetail extends Project {
  /** Empty when the project has none; at most 280 characters. */
  description: string;
  org_id: string;
  org_slug: string;
  /** The signed-in user's effective project role. */
  role: ProjectRole;
  created_at: string;
  /** When the name, description or repository link last changed. */
  updated_at: string;
  /** Null when unknown (older projects, deleted user). */
  created_by: string | null;
  /** The https URL of the source repository; null when none is set. */
  repository_url: string | null;
  /** Commit URL with `{commit}`; null without a repository or on an unknown host. */
  commit_url_template: string | null;
  /** Release URL with `{release}`; null under the same conditions. */
  release_url_template: string | null;
  /** While set, ingest answers 403 `project_paused` to the project's keys. */
  paused_at: string | null;
  paused_by: string | null;
  /** The current slug: differs from the one asked for when that one was retired by a rename (#794). */
  canonical_slug: string;
  /** How releases are ordered (ADR 0026): by first seen, or by semantic version. */
  release_ordering?: ReleaseOrdering;
}

/** A deleted project, restorable until `purge_after` (`DeletedProject`, #753 D8). */
export interface DeletedProject {
  id: string;
  /** Reserved until the purge. */
  slug: string;
  name: string;
  description: string;
  created_at: string;
  deleted_at: string;
  purge_after: string;
}

/** The fixed environment palette (`Environment.color`). */
export type EnvironmentColor = "gray" | "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple";

/** One environment of a project with its settings (`Environment`, #753 D11). */
export interface Environment {
  name: string;
  is_production: boolean;
  color: EnvironmentColor | null;
  /** Index in the project's order, 0 first. */
  position: number;
  /** Hidden environments still ingest; pickers leave them out by default. */
  hidden: boolean;
  hidden_at: string | null;
  /** Whether Incidents of a non-production environment notify; production ones always do. */
  incident_notifications: boolean;
  /** `sdk` when ingest registered it, `dashboard` when someone added it. */
  source: "sdk" | "dashboard";
  first_seen_at: string | null;
  last_seen_at: string | null;
  created_at: string;
  /** Data seen within the install's telemetry retention. */
  has_data: boolean;
  /** Active API keys pinned to it. */
  api_keys: number;
  /** Health checks that use it. */
  health_checks: number;
  /** False when it has data, a pinned key or a health check: hide it instead. */
  deletable: boolean;
}

/** `GET /projects/{slug}/environments` and `PUT .../environments/order`: hidden ones included, in order. */
export interface EnvironmentsList {
  environments: Environment[] | null;
  max_environments: number;
}

/** `PATCH /projects/{slug}/environments/{name}`: an omitted field is unchanged; color `none` clears it. */
export interface UpdateEnvironmentRequest {
  is_production?: boolean;
  color?: EnvironmentColor | "none";
  hidden?: boolean;
  /** Needs `alerts.manage` (project admins), not just `project.update`. */
  incident_notifications?: boolean;
  /** Past the end moves it last. */
  position?: number;
}

/** A telemetry signal with its own retention (`RetentionSignal.key`). */
export type RetentionSignalKey =
  | "requests"
  | "logs"
  | "spans"
  | "rollups_1m"
  | "rollups_1h"
  | "resources"
  | "resources_1h"
  | "rum_events"
  | "rum_replays"
  | "instance_rollups_1m"
  | "deploys"
  | "releases"
  | "bodies";

/** How long one signal is kept (`RetentionSignal`, #753 D10); read-only in the UI. */
export interface RetentionSignal {
  key: RetentionSignalKey;
  label: string;
  period_days: number;
  /** What the signal holds and which screens read it. */
  covers: string;
  /** Whether the install may change it (`retention.<key>`); never per project. */
  configurable: boolean;
}

/** `GET /projects/{slug}/retention`: one entry per signal, in display order. */
export interface Retention {
  signals: RetentionSignal[] | null;
}

/** SDK delivery counters summed over the instances seen in the last hour. */
export interface AppSdkStats {
  instances: number;
  queued_records: number;
  sent_records: number;
  failed_batches: number;
  dropped_records: number;
  /** `dropped_records` by reason, as the SDKs name them (`queue_full`, `retries_exhausted`, ...). */
  drop_counts: Record<string, number>;
}

/** The part of `GET /apps/{id}/status` the ingest health panel reads. */
export interface AppHealthStatus {
  app_id: string;
  app: string;
  status: "reporting" | "stale" | "silent" | "never";
  last_seen_at: string | null;
  sdk_stats: AppSdkStats;
  ingest_today?: IngestCounts;
}

/** One SDK instance (process) of `GET /apps/{id}/status`, as its last heartbeat described it. */
export interface AppInstance {
  instance_id: string;
  environment: string;
  sdk_name: string;
  sdk_version: string;
  /** Empty for an SDK APILens does not publish. */
  sdk_latest_version: string;
  sdk_outdated: boolean;
  /** Language runtime and version, e.g. `python 3.13.1`. */
  runtime: string;
  /** Empty when not configured. */
  release: string;
  commit: string;
  first_seen_at: string;
  last_seen_at: string;
  // M7 (#1124): where the process runs, how it ended, its latest resources and request stats.
  // Absent from servers before M7; empty strings and nulls when the SDK did not report them.
  /** Operating-system process id; null when the SDK did not send one. */
  pid?: number | null;
  /** The instance's own reporting state (heartbeat in the last 2 minutes, the last hour, or older). */
  status?: "reporting" | "stale" | "silent";
  /** SDK delivery counters as its last heartbeat sent them. */
  stats?: Record<string, unknown>;
  hostname?: string;
  /** The hostname is the SDK's guess (no Downward API or platform file named it). */
  hostname_guess?: boolean;
  container_id?: string;
  pod_name?: string;
  pod_uid?: string;
  namespace?: string;
  node_name?: string;
  /** Where the process runs: `k8s`, `ecs`, `cloud_run`, `app_engine`, `heroku`, `fly`, `lambda`, `vm`, `bare`; empty when unknown. */
  platform?: string;
  region?: string;
  process_start_time?: string | null;
  uptime_s?: number | null;
  /** When the process ended; null while it runs. */
  ended_at?: string | null;
  ended_reason?: InstanceEndedReason;
  /** The latest resources snapshot; null for an SDK too old to sample resources (or sampling off). */
  resources?: InstanceResources | null;
  /** The last hour, one point per minute (60 points), null where no heartbeat landed. */
  spark?: InstanceSpark | null;
  /** Request stats of the last 15 minutes; null when the SDK does not tag requests with the instance. */
  requests?: InstanceRequests | null;
  /** Server-side signals (#1125): a noisy instance, a memory leak. */
  signals?: InstanceSignal[] | null;
}

/** How an instance ended: empty while it runs. */
export type InstanceEndedReason = "" | "graceful" | "restart" | "oom" | "suspected_oom";

/** Where an instance's CPU and memory limit came from (D2). */
export type LimitSource = "cgroup_v2" | "cgroup_v1" | "ecs" | "vm" | "host" | "none" | "";

/** The latest resources of one instance (`AppInstance.resources`); null fields were not measured. */
export interface InstanceResources {
  limit_source: LimitSource;
  /** CPU as a percentage (0 to 100) of the limit, or of the host's cores without one. */
  cpu_pct: number | null;
  cpu_cores: number | null;
  cpu_limit_cores: number | null;
  /** Bytes. */
  mem_working_set: number | null;
  mem_rss: number | null;
  mem_pss: number | null;
  mem_limit: number | null;
  /** The working set as a percentage (0 to 100) of the memory limit. */
  mem_pct: number | null;
  /** The share (0 to 1) of CPU periods throttled. */
  throttled_ratio: number | null;
  runtime: InstanceRuntime | null;
}

/** The runtime headline of an instance's snapshot. */
export interface InstanceRuntime {
  event_loop_p99?: number;
  /** Bytes. */
  heap_used?: number;
  gc_pause_ms?: number;
}

/**
 * One process in an instance's container (D8): never argv, environ or cwd. The heartbeat carries
 * the top 20 (`ResourceProcess`); `GET /apps/{id}/status` does not return them yet, so the drawer
 * shows them only when a server adds `resources.processes` (the fake does).
 */
export interface InstanceProcess {
  pid: number;
  ppid?: number | null;
  /** `/proc/<pid>/comm`, at most 15 characters. */
  comm: string;
  cpu_pct?: number | null;
  /** Bytes. */
  rss?: number | null;
}

/** An instance's last hour, one point per minute: CPU % of the limit and memory in bytes (its RSS, else its container's working set). */
export interface InstanceSpark {
  cpu_pct: (number | null)[];
  mem: (number | null)[];
}

/** An instance's requests over the last 15 minutes. */
export interface InstanceRequests {
  rpm: number;
  p95_ms: number;
  /** Responses with status 400 or above, as a percentage (0 to 100). */
  error_pct: number;
}

/** A signal on an instance: `noisy` (an outlier against its peers) or `leak` (memory grows; value in MB/h). */
export interface InstanceSignal {
  kind: "noisy" | "leak";
  metric: string;
  value: number;
  detail: string;
}

/** A metric of `GET /apps/{id}/resources`. */
export type ResourceMetric =
  | "cpu_pct"
  | "cpu_cores"
  | "mem_working_set"
  | "mem_rss"
  | "mem_pss"
  | "mem_pct"
  | "throttled_ratio"
  | "event_loop_p99"
  | "elu"
  | "heap_used"
  | "gc_pause"
  | "threads"
  | "pool_used";

/** The unit a resources series is in: percent is 0 to 100, ratio 0 to 1. */
export type ResourceUnit = "percent" | "cores" | "bytes" | "ms" | "ratio" | "count";

/** One bucket of a resources series: null values are a gap (no heartbeat landed), never zero. */
export interface ResourcePoint {
  t: string;
  avg: number | null;
  min: number | null;
  max: number | null;
  /** Instances (or containers, for container metrics) behind the bucket. */
  instances: number;
}

/** `GET /apps/{id}/resources` (#1123): one metric over a window, an average with a min–max band. */
export interface ResourceSeries {
  metric: ResourceMetric;
  unit: ResourceUnit;
  range: string;
  /** The window, bucket-aligned: from inclusive, to exclusive. */
  from: string;
  to: string;
  bucket_seconds: number;
  /** The limit in the series' unit (memory limit, CPU limit cores); null without one. */
  limit: number | null;
  points: ResourcePoint[] | null;
}

/** The scope of a resources read. */
export interface ResourceQuery {
  metric: ResourceMetric;
  range?: QueryRange;
  /** Empty means every environment. */
  environment?: string;
  instance?: string;
  container?: string;
}

/** What an instance event says happened: inferred restarts and OOM kills (D10). */
export type InstanceEventKind = "restart" | "oom" | "suspected_oom" | "oom_kill";

/** One event of `GET /apps/{id}/instance-events` (#1126). */
export interface InstanceEvent {
  kind: InstanceEventKind;
  at: string;
  environment: string;
  instance_id: string;
  container_id: string;
  pod_name: string;
  details: Record<string, unknown> | null;
}

/** `GET /apps/{id}/instance-events`. */
export interface InstanceEvents {
  range: string;
  from: string;
  to: string;
  /** Newest first, at most 1000. */
  events: InstanceEvent[] | null;
}

/** `GET /apps/{id}/status?project=` (#582) as the Apps overview (#591) and an app's page (#995) read it: also per environment, per SDK and per instance. */
export interface AppStatus extends AppHealthStatus {
  status: AppReporting;
  environments: AppEnvironmentStatus[] | null;
  sdks: AppSdk[] | null;
  /** The 100 most recently seen instances, newest first; absent from older servers. */
  instances?: AppInstance[] | null;
  /** The cursor of the next page of instances; null on the last page (M7). */
  next_cursor?: string | null;
}

// Health checks (#608): active HTTP checks of an app environment (`/projects/{project}/alerts/
// health-checks`). Every minute APILens sends GET to the URL (5 s timeout, one retry); a check
// whose retry fails too is down and opens an event carrying the failed request. Shapes as in
// api/openapi/apilens.v1.json.

/** What one probe of a check saw (`HealthCheckProbe`). */
export interface HealthCheckProbe {
  ok: boolean;
  /** 0 when no response arrived. */
  status_code: number;
  expected_status: number;
  latency_ms: number;
  /** The failure class (`timeout`, `connection refused`, `unexpected status 503`, ...); absent when it passed. */
  error?: string;
  /** The start of a failed response's body, masked by the privacy policy, at most 1024 bytes. */
  body_snippet?: string;
  body_truncated?: boolean;
  /** 1, or 2 with the retry. */
  attempts: number;
  checked_at: string;
}

/** `GET /projects/{project}/alerts/health-checks/{id}`. */
export interface HealthCheck {
  id: string;
  app_id: string;
  environment: string;
  url: string;
  expected_status: number;
  enabled: boolean;
  status: "up" | "down";
  status_since: string;
  /** Null before the first probe. */
  checked_at: string | null;
  /** Absent before the first probe. */
  last_result?: HealthCheckProbe;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** One failure of a check (`GET .../health-checks/{id}/events`), from the failed probe to the one that passed again. */
export interface HealthCheckEvent {
  id: string;
  state: "triggered" | "resolved";
  started_at: string;
  ended_at: string | null;
  notified_at: string | null;
  /** The failed request that opened the event. */
  failure: HealthCheckProbe;
}

/** `POST /projects/{project}/alerts/health-checks`. */
export interface CreateHealthCheckRequest {
  app_id: string;
  environment: string;
  url: string;
  expected_status?: number;
  enabled?: boolean;
}

/** The built-in patterns of `GET|PUT /projects/{slug}/privacy-policy`, applied always. */
export interface PrivacyDefaults {
  mask_query_params: string[] | null;
  mask_headers: string[] | null;
  /** Header names (lower case, matched exactly). */
  sensitive_headers: string[] | null;
  mask_body_fields: string[] | null;
}

/** `GET|PUT /projects/{slug}/privacy-policy` (#562): the project's server-side deny list. */
export interface PrivacyPolicy {
  /** The app slug the policy is scoped to; null for the project-wide policy. */
  app: string | null;
  /** Case-insensitive RE2 patterns, on top of the defaults. */
  mask_query_params: string[] | null;
  mask_headers: string[] | null;
  mask_body_fields: string[] | null;
  defaults: PrivacyDefaults;
  /** Null when the policy was never saved (only the defaults apply). */
  updated_at: string | null;
}

export interface PutPrivacyPolicyRequest {
  mask_query_params: string[];
  mask_headers: string[];
  mask_body_fields: string[];
}

/** Records each inbound filter dropped over the last `days` UTC days, summed over the project's apps. */
export interface InboundFilteredCounts {
  days: number;
  health_checks: number;
  bots: number;
  localhost: number;
  paths: number;
  ips: number;
}

/** `GET|PUT /projects/{slug}/inbound-filters`: request records the ingest edge drops before storing them. */
export interface InboundFilters {
  /** Drop requests to /health, /healthz, /ready, /ping and the like. */
  health_checks: boolean;
  /** Drop requests from crawlers and uptime monitors, by user agent. */
  bots: boolean;
  /** Drop requests from 127.0.0.0/8 and ::1. */
  localhost: boolean;
  /** Path globs: `*` within a segment, `**` across. */
  paths: string[] | null;
  /** Client IPs or CIDR ranges, canonical. */
  ips: string[] | null;
  /** Null when the filters were never saved (the defaults apply). */
  updated_at: string | null;
  /** The user (id) who last saved them; null if never saved or that user is gone. */
  updated_by: string | null;
  /** Null when the install keeps no ingest counters. */
  filtered: InboundFilteredCounts | null;
}

export interface PutInboundFiltersRequest {
  health_checks: boolean;
  bots: boolean;
  localhost: boolean;
  paths: string[];
  ips: string[];
}

// Endpoint detail (#571, #572, #573), read by the endpoint page (#593). Shapes as in
// api/openapi/apilens.v1.json; the path is the route template, sent as one encoded segment.

/** Status class filter of the endpoint reads (the errors read takes none). */
export type StatusClass = "all" | "2xx" | "3xx" | "4xx" | "5xx";

/** The scope of the endpoint reads: range, environment, app, status class and consumer; empty means all. */
export interface EndpointQuery {
  range?: QueryRange;
  env?: string;
  /** An app's id (#974): the endpoint as that app serves it; absent means every app. */
  app?: string;
  status?: StatusClass;
  consumer?: string;
}

/** The time frame every endpoint read answers with. */
interface EndpointFrame {
  method: string;
  path: string;
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
}

/** A top consumer of an endpoint. */
export interface EndpointConsumer extends StatusSplit {
  consumer_id: string;
  consumer_name: string;
}

/** `GET /endpoints/{method}/{path}/requests`. */
export interface EndpointRequests extends EndpointFrame {
  summary: StatusSplit & { requests_per_minute: number };
  points: (StatusSplit & { ts: string })[] | null;
  /** Top consumers by requests (at most 10). */
  consumers: EndpointConsumer[] | null;
}

/** Errors with their rates; expected status codes are not errors. */
export interface ErrorSplit {
  requests: number;
  client_errors: number;
  server_errors: number;
  client_error_rate: number;
  server_error_rate: number;
}

/** An error status code of an endpoint. */
export interface EndpointStatusCount {
  status_code: number;
  count: number;
  share: number;
  consumers: number;
  last_seen: string;
}

/** Validation errors grouped by (loc, msg, type). */
export interface EndpointValidationError {
  loc: string;
  msg: string;
  type: string;
  count: number;
  consumers: number;
  last_seen: string;
}

/**
 * Server exceptions grouped by fingerprint (exception type and top in-app frame, else the message
 * with ids replaced), with the latest message and stack trace.
 */
export interface EndpointException {
  /** Group key: hash of the exception type and the top in-app frame (else the message with ids replaced). */
  fingerprint: string;
  exception_type: string;
  /** Message of the latest occurrence. */
  message: string;
  /** Top in-app frame, line number left out, e.g. `app/orders.py:get_order`; empty when none was found. */
  top_frame: string;
  count: number;
  consumers: number;
  first_seen: string;
  last_seen: string;
  stack_trace: string;
  trace_id: string;
}

/** `GET /endpoints/{method}/{path}/errors`. */
export interface EndpointErrors extends EndpointFrame {
  summary: ErrorSplit;
  points: (ErrorSplit & { ts: string })[] | null;
  statuses: EndpointStatusCount[] | null;
  validation_errors: EndpointValidationError[] | null;
  exceptions: EndpointException[] | null;
}

/** A response-time histogram bucket; the last has no `to_ms`. */
export interface LatencyBucket {
  from_ms: number;
  to_ms?: number;
  count: number;
}

/** `GET /endpoints/{method}/{path}/latency`. */
export interface EndpointLatency extends EndpointFrame {
  summary: {
    requests: number;
    avg_ms: number;
    max_ms: number;
    p50_ms: number;
    p75_ms: number;
    p90_ms: number;
    p95_ms: number;
    p99_ms: number;
    apdex: number | null;
  };
  points: { ts: string; requests: number; p50_ms: number; p75_ms: number; p95_ms: number }[] | null;
  /** 14 log-spaced buckets. */
  histogram: LatencyBucket[] | null;
}

/** A body-size histogram bucket; the last has no `to_bytes`. */
export interface SizeBucket {
  from_bytes: number;
  to_bytes?: number;
  count: number;
}

/** `GET /endpoints/{method}/{path}/transfer`. */
export interface EndpointTransfer extends EndpointFrame {
  summary: { requests: number; request_bytes: number; response_bytes: number; avg_request_bytes: number; avg_response_bytes: number };
  points: { ts: string; requests: number; request_bytes: number; response_bytes: number }[] | null;
  request_size_histogram: SizeBucket[] | null;
  response_size_histogram: SizeBucket[] | null;
}

/** `GET|PUT /apps/{id}/endpoints/{method}/{path}/settings`. */
export interface EndpointSettings {
  app_id: string;
  method: string;
  path: string;
  expected_status_codes: number[] | null;
  /** Null means the app default. */
  latency_threshold_ms: number | null;
  excluded: boolean;
  /** Null when never saved (the defaults apply). */
  updated_at: string | null;
}

export interface PutEndpointSettingsRequest {
  expected_status_codes: number[];
  latency_threshold_ms: number | null;
  excluded: boolean;
}

/**
 * The body of `POST /projects/{project}/exports` (#579): the request log filter of an export, the
 * fields meaning what the query parameters of `GET /requests` mean. `{}` exports the last 24 hours.
 */
export interface ExportFilterBody {
  range?: QueryRange;
  env?: string;
  /** An app's id (#974); absent means every app. */
  app?: string;
  consumer_id?: string;
  consumer_group?: string;
  ip?: string;
  method?: string;
  path?: string;
  url_contains?: string;
  payload_contains?: string;
  request_size_min?: number;
  request_size_max?: number;
  response_size_min?: number;
  response_size_max?: number;
  status?: string;
  latency_min?: number;
  latency_max?: number;
  sampled?: "true" | "false";
  trace_id?: string;
  /** Explore's `field:op:value` conditions (#1052), as the `filter` parameter of `GET /requests`. */
  filters?: string[];
}

export type ExportStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "expired";

/**
 * `POST /projects/{project}/exports`, `GET /exports/{id}`, `POST /exports/{id}/cancel` (#579): a
 * gzip-compressed CSV of the filtered request log, written by a background job. Completed exports
 * expire 24 hours after they finish.
 */
export interface RequestExport {
  id: string;
  status: ExportStatus;
  filter: ExportFilterBody;
  from: string;
  to: string;
  row_limit: number;
  /** Null until the job starts. */
  total_rows: number | null;
  rows_written: number;
  /** 0 to 1; 1 once completed. */
  progress: number;
  size_bytes: number;
  /** Why a failed export failed. */
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  expires_at: string | null;
  /** Signed, relative to the API origin, while completed; needs no Authorization header. */
  download_url: string | null;
  download_url_expires_at: string | null;
}

// Errors dashboard, status-centric (#581), read by the Errors page (#594). Expected status codes
// of each endpoint are not errors and excluded endpoints are left out, as on every dashboard read.

/** An error status code over the range: `GET /errors/status` → statuses. */
export interface ErrorStatusRow {
  status_code: number;
  count: number;
  /** count / requests of the range. */
  share: number;
  endpoints: number;
  consumers: number;
  first_seen: string;
  last_seen: string;
  /** The endpoint that answered with it when it is the only one (#1002); absent when several did. */
  endpoint?: { method: string; path: string };
}

/** `GET /errors/status`. */
export interface ErrorStatuses {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  summary: ErrorSplit;
  /** Requests and errors of the window just before the range (#1000); absent when it had no requests. */
  previous?: ErrorSplit;
  points: (ErrorSplit & { ts: string })[] | null;
  /** Occurrences of each error status code per bucket, aligned with points, in statuses order. */
  series: { status_code: number; counts: number[] | null }[] | null;
  statuses: ErrorStatusRow[] | null;
}

/** An endpoint that answered with the status code: `GET /errors/status/{code}` → endpoint_breakdown. */
export interface ErrorStatusEndpoint {
  method: string;
  path: string;
  count: number;
  consumers: number;
  last_seen: string;
  validation_errors: number;
  exceptions: number;
}

/** A consumer that got the status code: `GET /errors/status/{code}` → consumer_breakdown. */
export interface ErrorStatusConsumer {
  consumer_id: string;
  consumer_name: string;
  count: number;
  /** count / occurrences. */
  share: number;
  first_seen: string;
  last_seen: string;
}

/** `GET /errors/status/{code}`. */
export interface ErrorStatusDetail {
  status_code: number;
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  occurrences: number;
  requests: number;
  share: number;
  per_hour: number;
  consumers: number;
  anonymous: number;
  endpoints: number;
  first_seen: string | null;
  last_seen: string | null;
  points: { ts: string; count: number }[] | null;
  endpoint_breakdown: ErrorStatusEndpoint[] | null;
  consumer_breakdown: ErrorStatusConsumer[] | null;
}

/** Failed requests grouped by endpoint and status: `GET /errors` → errors. */
export interface ErrorGroup {
  method: string;
  path: string;
  status_code: number;
  count: number;
  consumers: number;
  last_seen: string;
}

// Performance (#595): the project's response times and the app-wide Apdex threshold.

/** `GET /traffic/latency`: the project's response-time report, excluded endpoints left out. */
export interface TrafficLatency {
  range: string;
  from: string;
  to: string;
  bucket_seconds: number;
  summary: EndpointLatency["summary"];
  /** The summary of the window just before the range (#1000); absent when it had no requests. */
  previous?: EndpointLatency["summary"];
  points: EndpointLatency["points"];
  /** 14 log-spaced buckets. */
  histogram: LatencyBucket[] | null;
}

/** `GET|PUT /apps/{id}/settings`: the app-wide latency (Apdex) threshold. */
export interface AppSettings {
  app_id: string;
  /** Null means the default of 500 ms. */
  latency_threshold_ms: number | null;
  /** The threshold in effect for the app's endpoints without their own. */
  apdex_threshold_ms: number;
}

// ---------------------------------------------------------------------------------------------
// Operations

/**
 * The typed client. Paths are relative to `/api/v1`. Each operation takes an optional
 * {@link CallOptions} last; authenticated ones require `accessToken`.
 */
/** The traffic reads' `range` and `env` query parameters; an empty environment is left out (all). */
function trafficScope(q: QueryRange | TrafficQuery): { range?: QueryRange; env?: string; app?: string; method?: string; path?: string; from?: string; to?: string; consumer?: string; status?: string } {
  const { range, env, app, method, path, from, to, consumer, status } = typeof q === "string" ? ({ range: q } as TrafficQuery) : q;
  return {
    ...(range ? { range } : {}),
    ...(env ? { env } : {}),
    ...(app ? { app } : {}),
    ...(method ? { method } : {}),
    ...(path ? { path } : {}),
    ...(from && to ? { from, to } : {}),
    ...(consumer ? { consumer } : {}),
    // "all" is the endpoint pages' "no status filter", never sent.
    ...(status && status !== "all" ? { status } : {}),
  };
}

/** The endpoint reads' query parameters; empty values and the `all` status are left out. */
function endpointScope(q: EndpointQuery): Query {
  return {
    ...trafficScope(q),
    ...(q.status && q.status !== "all" ? { status: q.status } : {}),
    ...(q.consumer ? { consumer: q.consumer } : {}),
  };
}

/** `/orgs/{slug}` or `/projects/{slug}`: where an audit read lives. */
function auditBase(scope: AuditScope): string {
  return "org" in scope ? `/orgs/${seg(scope.org)}` : `/projects/${seg(scope.project)}`;
}

/** Query parameters without the empty ones. */
function compact(q: object): Query {
  const out: Query = {};
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") out[k] = v as string | number | boolean;
  return out;
}

export function createClient(config: ClientConfig) {
  const request = makeRequest(config);
  type Authed = CallOptions & { accessToken: string };

  return {
    // identity: sign-in -------------------------------------------------------------------
    providers: (o?: CallOptions) => request<AuthProviders>("GET", "/auth/providers", o),
    ssoLookup: (email: string, o?: CallOptions) =>
      request<SSOLookup>("GET", "/auth/sso/lookup", { ...o, query: { email } }),
    emailStart: (body: EmailStartRequest, o?: CallOptions) =>
      request<EmailStartResponse>("POST", "/auth/email/start", { ...o, body }),
    emailVerify: (body: { email: string; code: string; remember?: boolean }, o?: CallOptions) =>
      request<SignInResult>("POST", "/auth/email/verify", { ...o, body }),
    emailVerifyLink: (body: { token: string; remember?: boolean }, o?: CallOptions) =>
      request<SignInResult>("POST", "/auth/email/verify-link", { ...o, body }),
    handoff: (body: { code: string; binding: string }, o?: CallOptions) =>
      request<SignInResult>("POST", "/auth/handoff", { ...o, body }),
    twoFactorExchange: (body: TwoFactorExchangeRequest, o?: CallOptions) =>
      request<TwoFactorExchangeResult>("POST", "/auth/2fa/exchange", { ...o, body }),
    twoFactorPending: (body: { pre_auth_token: string }, o?: CallOptions) =>
      request<TwoFactorPending>("POST", "/auth/2fa/pending", { ...o, body }),
    twoFactorTrusted: (body: { pre_auth_token: string; trusted_browser_token: string }, o?: CallOptions) =>
      request<SessionBundle>("POST", "/auth/2fa/trusted", { ...o, body }),
    passkeyLoginOptions: (body: { email?: string } = {}, o?: CallOptions) =>
      request<PasskeyLoginOptions>("POST", "/auth/passkeys/login/options", { ...o, body }),
    passkeyLoginVerify: (body: PasskeyLoginVerifyRequest, o?: CallOptions) =>
      request<SessionBundle>("POST", "/auth/passkeys/login/verify", { ...o, body }),
    passkeyLoginConfirm: (body: { pending_token: string }, o?: CallOptions) =>
      request<SessionBundle>("POST", "/auth/passkeys/login/confirm", { ...o, body }),
    passkeyRegisterOptions: (o: Authed) =>
      request<PasskeyRegisterOptions>("POST", "/auth/passkeys/register/options", o),
    passkeyRegisterVerify: (body: PasskeyRegisterVerifyRequest, o: Authed) =>
      request<Passkey>("POST", "/auth/passkeys/register/verify", { ...o, body }),
    reauthOptions: (body: { send_email_code?: boolean; next?: string }, o: Authed) =>
      request<ReauthOptions>("POST", "/auth/reauth/options", { ...o, body }),
    reauthVerify: (body: ReauthVerifyRequest, o: Authed) =>
      request<ReauthVerified>("POST", "/auth/reauth/verify", { ...o, body }),

    // identity: OpenID provider sign-in (#301) ---------------------------------------------
    oidcRequest: (id: string, o?: CallOptions) =>
      request<OidcRequest>("GET", `/auth/oidc/requests/${seg(id)}`, o),
    oidcComplete: (id: string, o: Authed) =>
      request<{ redirect_to: string }>("POST", `/auth/oidc/requests/${seg(id)}/complete`, o),
    // identity: account recovery (2FA device lost) -----------------------------------------
    recoveryRequest: (body: { email: string }, o?: CallOptions) =>
      request<{ sent: boolean }>("POST", "/auth/recovery/request", { ...o, body }),
    recoveryStatus: (token: string, o?: CallOptions) =>
      request<RecoveryStatus>("GET", "/auth/recovery/status", { ...o, query: { token } }),
    recoveryConfirm: (body: { token: string }, o?: CallOptions) =>
      request<RecoveryConfirmed>("POST", "/auth/recovery/confirm", { ...o, body }),
    recoveryCancel: (body: { token: string }, o?: CallOptions) =>
      request<void>("POST", "/auth/recovery/cancel", { ...o, body }),

    // identity: two-factor settings (#342) ------------------------------------------------
    twoFactorStatus: (o: Authed) => request<TwoFactorStatus>("GET", "/auth/2fa/status", o),
    twoFactorEnable: (o: Authed) => request<TwoFactorEnrollment>("POST", "/auth/2fa/enable", o),
    twoFactorVerify: (body: { code: string; pending_id?: string }, o: Authed) =>
      request<BackupCodes>("POST", "/auth/2fa/verify", { ...o, body }),
    twoFactorReplace: (o: Authed) => request<TwoFactorEnrollment>("POST", "/auth/2fa/replace", o),
    twoFactorReplaceVerify: (body: { code: string; pending_id?: string }, o: Authed) =>
      request<void>("POST", "/auth/2fa/replace/verify", { ...o, body }),
    twoFactorDisable: (body: TwoFactorDisableRequest, o: Authed) =>
      request<void>("POST", "/auth/2fa/disable", { ...o, body }),
    twoFactorRegenerate: (body: TwoFactorDisableRequest, o: Authed) =>
      request<BackupCodes>("POST", "/auth/2fa/backup-codes/regenerate", { ...o, body }),

    // identity: sessions ------------------------------------------------------------------
    refresh: (body: { refresh_token: string }, o?: CallOptions) =>
      request<SessionBundle>("POST", "/auth/refresh", { ...o, body }),
    logout: (body: { refresh_token: string }, o?: CallOptions) =>
      request<void>("POST", "/auth/logout", { ...o, body }),

    // identity / api: current user --------------------------------------------------------
    me: (o: Authed) => request<User>("GET", "/users/me", o),
    context: (o: Authed) => request<UserContext>("GET", "/users/me/context", o),
    updateMe: (body: UpdateMeRequest, o: Authed) => request<User>("PATCH", "/users/me", { ...o, body }),
    updateOnboarding: (body: UpdateOnboardingRequest, o: Authed) =>
      request<Onboarding>("PATCH", "/users/me/onboarding", { ...o, body }),
    deleteMe: (o: Authed) => request<AccountDeleted>("DELETE", "/users/me", o),
    startEmailChange: (body: { new_email: string }, o: Authed) =>
      request<EmailChangeStarted>("POST", "/users/me/email/change", { ...o, body }),
    confirmEmailChange: (body: { code: string }, o: Authed) =>
      request<User>("POST", "/users/me/email/confirm", { ...o, body }),

    // identity: the signed-in user's sessions ---------------------------------------------
    listSessions: (o: Authed) => request<{ sessions: SessionInfo[] }>("GET", "/users/me/sessions", o),
    revokeSession: (id: string, o: Authed) => request<void>("DELETE", `/users/me/sessions/${seg(id)}`, o),
    revokeOtherSessions: (o: Authed) =>
      request<{ revoked: number }>("POST", "/users/me/sessions/revoke-others", o),
    // identity: the signed-in user's passkeys (#265) --------------------------------------
    listMyPasskeys: (o: Authed) => request<{ passkeys: Passkey[] | null }>("GET", "/users/me/passkeys", o),
    renameMyPasskey: (id: string, body: { name: string }, o: Authed) =>
      request<Passkey>("PATCH", `/users/me/passkeys/${seg(id)}`, { ...o, body }),
    deleteMyPasskey: (id: string, o: Authed) => request<void>("DELETE", `/users/me/passkeys/${seg(id)}`, o),

    // api: invitations --------------------------------------------------------------------
    invitationLookup: (token: string, o?: CallOptions) =>
      request<InvitationPreview>("GET", `/auth/invitations/${seg(token)}`, o),
    invitationJoin: (token: string, body: { first_name?: string; last_name?: string; remember?: boolean }, o?: CallOptions) =>
      request<InvitationJoined>("POST", `/auth/invitations/${seg(token)}/join`, { ...o, body }),
    invitationVerify: (token: string, body: { code: string; remember?: boolean }, o?: CallOptions) =>
      request<SignInResult>("POST", `/auth/invitations/${seg(token)}/verify`, { ...o, body }),
    invitationAccept: (token: string, o: Authed) =>
      request<InvitationAccepted>("POST", `/auth/invitations/${seg(token)}/accept`, o),

    // api: alert email unsubscribe links (public) -----------------------------------------
    emailSubscription: (token: string, o?: CallOptions) =>
      request<EmailSubscription>("GET", `/auth/email-unsubscribe/${seg(token)}`, o),
    unsubscribeEmail: (token: string, o?: CallOptions) =>
      request<EmailSubscription>("POST", `/auth/email-unsubscribe/${seg(token)}`, o),
    resubscribeEmail: (token: string, o?: CallOptions) =>
      request<EmailSubscription>("POST", `/auth/email-unsubscribe/${seg(token)}/resubscribe`, o),

    // api: organizations ------------------------------------------------------------------
    listOrgs: (o: Authed) => request<Org[]>("GET", "/orgs", o),
    getOrg: (slug: string, o: Authed) => request<Org>("GET", `/orgs/${seg(slug)}`, o),
    updateOrg: (slug: string, body: UpdateOrgRequest, o: Authed) =>
      request<Org>("PATCH", `/orgs/${seg(slug)}`, { ...o, body }),
    deleteOrg: (slug: string, o: Authed) => request<void>("DELETE", `/orgs/${seg(slug)}`, o),
    // Looks up the domain's TXT record: `domain_txt_not_found` until it shows up, `domain_taken` when another org verified it.
    verifyOrgDomain: (slug: string, domain: string, o: Authed) =>
      request<Org>("POST", `/orgs/${seg(slug)}/domains/${seg(domain)}/verify`, o),
    createOrg: (body: CreateOrgRequest, o: Authed) =>
      request<Org>("POST", "/orgs", { ...o, body }),
    restoreOrg: (slug: string, o: Authed) => request<Org>("POST", `/orgs/${seg(slug)}/restore`, o),
    orgSlugAvailable: (slug: string, o: Authed) =>
      request<SlugAvailability>("GET", "/orgs/slug-available", { ...o, query: { slug } }),
    // Invitations to my address: `not_found` for someone else's, `invitation_not_pending` when already used.
    listMyInvitations: (o: Authed) => request<MyInvitation[] | null>("GET", "/users/me/invitations", o),
    acceptMyInvitation: (id: string, o: Authed) =>
      request<Org>("POST", `/users/me/invitations/${seg(id)}/accept`, o),

    // api: organization SSO connection (#300) -----------------------------------------------
    getOrgSSO: (slug: string, o: Authed) => request<SSOConnection>("GET", `/orgs/${seg(slug)}/sso`, o),
    putOrgSSO: (slug: string, body: PutSSORequest, o: Authed) =>
      request<SSOConnection>("PUT", `/orgs/${seg(slug)}/sso`, { ...o, body }),
    deleteOrgSSO: (slug: string, o: Authed) => request<void>("DELETE", `/orgs/${seg(slug)}/sso`, o),
    testOrgSSO: (slug: string, issuer: string | undefined, o: Authed) =>
      request<SSOTestResult>("POST", `/orgs/${seg(slug)}/sso/test`, { ...o, body: issuer ? { issuer } : {} }),

    // api: organization members (#280) and invitations (#281) ---------------------------------
    listMembers: (slug: string, o: Authed) =>
      request<Member[] | null>("GET", `/orgs/${seg(slug)}/members`, o),
    changeMemberRole: (slug: string, userId: string, role: OrgRole, o: Authed) =>
      request<Member>("PATCH", `/orgs/${seg(slug)}/members/${seg(userId)}`, { ...o, body: { role } }),
    removeMember: (slug: string, userId: string, o: Authed) =>
      request<void>("DELETE", `/orgs/${seg(slug)}/members/${seg(userId)}`, o),
    transferOwnership: (slug: string, userId: string, o: Authed) =>
      request<void>("POST", `/orgs/${seg(slug)}/transfer-ownership`, { ...o, body: { user_id: userId } }),
    /** `projectGrants` (#809): project roles every invitation carries and applies on accept. */
    createInvitations: (slug: string, invites: InviteEntry[], o: Authed, projectGrants?: ProjectGrantEntry[]) =>
      request<{ results: InviteResult[] | null }>("POST", `/orgs/${seg(slug)}/invitations`, { ...o, body: projectGrants?.length ? { invites, project_grants: projectGrants } : { invites } }),
    listInvitations: (slug: string, o: Authed) =>
      request<Invitation[] | null>("GET", `/orgs/${seg(slug)}/invitations`, o),
    resendInvitation: (slug: string, id: string, o: Authed) =>
      request<Invitation>("POST", `/orgs/${seg(slug)}/invitations/${seg(id)}/resend`, o),
    revokeInvitation: (slug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/orgs/${seg(slug)}/invitations/${seg(id)}`, o),

    // api: projects -----------------------------------------------------------------------
    listProjects: (orgSlug: string, o: Authed) =>
      request<Project[]>("GET", `/orgs/${seg(orgSlug)}/projects`, o),
    createProject: (orgSlug: string, body: CreateProjectRequest, o: Authed) =>
      request<Project>("POST", `/orgs/${seg(orgSlug)}/projects`, { ...o, body }),
    getProject: (slug: string, o: Authed) => request<ProjectDetail>("GET", `/projects/${seg(slug)}`, o),
    updateProject: (slug: string, body: UpdateProjectRequest, o: Authed) =>
      request<ProjectDetail>("PATCH", `/projects/${seg(slug)}`, { ...o, body }),
    projectSlugAvailable: (slug: string, o: Authed) =>
      request<SlugAvailability>("GET", "/projects/slug-available", { ...o, query: { slug } }),
    ingestStatus: (projectSlug: string, o: Authed) =>
      request<IngestStatus>("GET", `/projects/${seg(projectSlug)}/ingest-status`, o),

    // query: dashboard reads as the signed-in user (#295) ----------------------------------
    listRequests: (projectSlug: string, q: { range?: QueryRange; limit?: number; cursor?: string } & RequestWindow & RequestLogFilters & RequestConditions, o: Authed) =>
      request<{ requests: RequestRow[] | null; next_cursor?: string }>("GET", "/requests", { ...o, query: { project: projectSlug, ...q } }),
    requestTimeline: (projectSlug: string, q: { range?: QueryRange; bucket?: "minute" | "hour" | "day" } & RequestWindow & RequestLogFilters & RequestConditions, o: Authed) =>
      request<RequestTimeline>("GET", "/requests/timeline", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /requests/facets` (#1052): requests per value of `field` under the other conditions. */
    requestFacets: (projectSlug: string, q: { range?: QueryRange; field: RequestFacetField; search?: string; limit?: number; offset?: number } & RequestWindow & RequestConditions, o: Authed) =>
      request<RequestFacets>("GET", "/requests/facets", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /requests/fields`: the fields extracted from the project's requests, most seen first; method and path narrow to one endpoint. */
    requestFields: (projectSlug: string, q: { method?: string; path?: string; namespace?: "query" | "body" | "response"; search?: string; limit?: number }, o: Authed) =>
      request<{ fields: RequestField[] | null }>("GET", "/requests/fields", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /requests/slowest` (#1001): the range's requests with the longest response time, slowest first. */
    slowestRequests: (projectSlug: string, q: TrafficQuery & { limit?: number }, o: Authed) =>
      request<{ requests: RequestRow[] | null }>("GET", "/requests/slowest", {
        ...o,
        query: { project: projectSlug, ...trafficScope(q), ...(q.limit !== undefined ? { limit: q.limit } : {}) },
      }),
    getRequest: (projectSlug: string, id: string, o: Authed) =>
      request<RequestDetailRead>("GET", `/requests/${seg(id)}`, { ...o, query: { project: projectSlug } }),
    trafficSummary: (projectSlug: string, q: QueryRange | TrafficQuery, o: Authed) =>
      request<TrafficSummary>("GET", "/traffic/summary", { ...o, query: { project: projectSlug, ...trafficScope(q) } }),
    appsTraffic: (projectSlug: string, q: Pick<TrafficQuery, "range" | "env" | "from" | "to">, o: Authed) =>
      request<AppsTraffic>("GET", "/traffic/apps", { ...o, query: { project: projectSlug, ...trafficScope(q) } }),
    trafficTimeseries: (projectSlug: string, q: TrafficQuery, o: Authed) =>
      request<TrafficTimeseries>("GET", "/traffic/timeseries", { ...o, query: { project: projectSlug, ...trafficScope(q) } }),
    listEndpoints: (projectSlug: string, q: TrafficQuery & { limit?: number }, o: Authed) =>
      request<{ endpoints: EndpointTraffic[] | null }>("GET", "/traffic/endpoints", {
        ...o,
        query: { project: projectSlug, ...trafficScope(q), ...(q.limit !== undefined ? { limit: q.limit } : {}) },
      }),
    deployChanges: (projectSlug: string, q: DeployChangesQuery, o: Authed) =>
      request<DeployChanges>("GET", "/deploys/changes", {
        ...o,
        query: { project: projectSlug, range: q.range, limit: q.limit, offset: q.offset || undefined, env: q.env || undefined, app: q.app || undefined },
      }),
    getDeploy: (projectSlug: string, id: string, o: Authed) =>
      request<DeployDetail>("GET", `/deploys/${seg(id)}`, { ...o, query: { project: projectSlug } }),
    deployComparison: (projectSlug: string, id: string, o: Authed) =>
      request<DeployComparison>("GET", `/deploys/${seg(id)}/comparison`, { ...o, query: { project: projectSlug } }),

    // api: releases (ADR 0026) --------------------------------------------------------------
    listReleases: (projectSlug: string, q: ReleaseListQuery, o: Authed) =>
      request<ReleaseList>("GET", "/releases", {
        ...o,
        query: {
          project: projectSlug,
          app: q.app || undefined,
          environment: q.environment || undefined,
          q: q.q || undefined,
          stage: q.stage,
          sort: q.sort,
          range: q.range,
          cursor: q.cursor || undefined,
          limit: q.limit,
        },
      }),
    getRelease: (projectSlug: string, id: string, q: { environment?: string; range?: ReleaseRange }, o: Authed) =>
      request<ReleaseDetail>("GET", `/releases/${seg(id)}`, { ...o, query: { project: projectSlug, environment: q.environment || undefined, range: q.range } }),
    releaseSeries: (projectSlug: string, id: string, q: { environment?: string; range?: ReleaseRange }, o: Authed) =>
      request<ReleaseSeries>("GET", `/releases/${seg(id)}/series`, { ...o, query: { project: projectSlug, environment: q.environment || undefined, range: q.range } }),
    releaseEndpoints: (projectSlug: string, id: string, q: { environment?: string; range?: ReleaseRange }, o: Authed) =>
      request<ReleaseEndpoints>("GET", `/releases/${seg(id)}/endpoints`, { ...o, query: { project: projectSlug, environment: q.environment || undefined, range: q.range } }),
    releaseDeploys: (projectSlug: string, id: string, o: Authed) =>
      request<{ deploys: ReleaseDeploy[] | null }>("GET", `/releases/${seg(id)}/deploys`, { ...o, query: { project: projectSlug } }),
    releaseCommits: (projectSlug: string, id: string, q: { cursor?: string; limit?: number }, o: Authed) =>
      request<ReleaseCommits>("GET", `/releases/${seg(id)}/commits`, { ...o, query: { project: projectSlug, cursor: q.cursor || undefined, limit: q.limit } }),
    releaseIssues: (projectSlug: string, id: string, q: { environment?: string; kind?: ReleaseIssueKind }, o: Authed) =>
      request<ReleaseIssues>("GET", `/releases/${seg(id)}/issues`, { ...o, query: { project: projectSlug, environment: q.environment || undefined, kind: q.kind } }),

    // api: alerts (#609) -------------------------------------------------------------------
    listAlertRules: (projectSlug: string, o: Authed) =>
      request<{ rules: AlertRule[] | null }>("GET", `/projects/${seg(projectSlug)}/alerts/rules`, o),
    getAlertRule: (projectSlug: string, id: string, o: Authed) =>
      request<AlertRule>("GET", `/projects/${seg(projectSlug)}/alerts/rules/${seg(id)}`, o),
    createAlertRule: (projectSlug: string, body: CreateAlertRuleBody, o: Authed) =>
      request<AlertRule>("POST", `/projects/${seg(projectSlug)}/alerts/rules`, { ...o, body }),
    updateAlertRule: (projectSlug: string, id: string, body: AlertRuleBody, o: Authed) =>
      request<AlertRule>("PUT", `/projects/${seg(projectSlug)}/alerts/rules/${seg(id)}`, { ...o, body }),
    /** `GET /projects/{project}/views`: the shared views and the caller's own of one surface. */
    listSavedViews: (projectSlug: string, surface: SavedViewSurface, o: Authed) =>
      request<{ views: SavedView[] | null }>("GET", `/projects/${seg(projectSlug)}/views`, { ...o, query: { surface } }),
    createSavedView: (projectSlug: string, body: { name: string; surface: SavedViewSurface; filter: Record<string, unknown>; shared: boolean }, o: Authed) =>
      request<SavedView>("POST", `/projects/${seg(projectSlug)}/views`, { ...o, body }),
    updateSavedView: (projectSlug: string, id: string, body: { name: string; filter: Record<string, unknown>; shared: boolean }, o: Authed) =>
      request<SavedView>("PUT", `/projects/${seg(projectSlug)}/views/${seg(id)}`, { ...o, body }),
    deleteSavedView: (projectSlug: string, id: string, o: Authed) => request<void>("DELETE", `/projects/${seg(projectSlug)}/views/${seg(id)}`, o),
    deleteAlertRule: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/alerts/rules/${seg(id)}`, o),
    listDetectors: (projectSlug: string, o: Authed) =>
      request<DetectorList>("GET", `/projects/${seg(projectSlug)}/detectors`, o),
    updateDetector: (projectSlug: string, key: string, body: { enabled?: boolean; sensitivity?: Sensitivity }, o: Authed) =>
      request<DetectorSetting>("PUT", `/projects/${seg(projectSlug)}/detectors/${seg(key)}`, { ...o, body }),
    updateDetectorApp: (projectSlug: string, key: string, appId: string, body: { enabled: boolean | null; sensitivity: Sensitivity | null }, o: Authed) =>
      request<DetectorAppOverride>("PUT", `/projects/${seg(projectSlug)}/detectors/${seg(key)}/apps/${seg(appId)}`, { ...o, body }),
    createDetectorExclusion: (projectSlug: string, key: string, body: { kind: DetectorExclusion["kind"]; app_id?: string; value?: string }, o: Authed) =>
      request<DetectorExclusion>("POST", `/projects/${seg(projectSlug)}/detectors/${seg(key)}/exclusions`, { ...o, body }),
    deleteDetectorExclusion: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/detectors/exclusions/${seg(id)}`, o),
    createMute: (projectSlug: string, body: CreateMuteBody, o: Authed) =>
      request<Mute>("POST", `/projects/${seg(projectSlug)}/mutes`, { ...o, body }),
    deleteMute: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/mutes/${seg(id)}`, o),
    listChannels: (projectSlug: string, o: Authed) =>
      request<{ channels: NotificationChannel[] | null }>("GET", `/projects/${seg(projectSlug)}/alerts/channels`, o),
    createChannel: (projectSlug: string, body: { type: ChannelType; name: string; config: ChannelConfig }, o: Authed) =>
      request<NotificationChannel>("POST", `/projects/${seg(projectSlug)}/alerts/channels`, { ...o, body }),
    updateChannel: (projectSlug: string, id: string, body: { name: string; config?: ChannelConfig }, o: Authed) =>
      request<NotificationChannel>("PUT", `/projects/${seg(projectSlug)}/alerts/channels/${seg(id)}`, { ...o, body }),
    deleteChannel: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/alerts/channels/${seg(id)}`, o),
    testChannel: (projectSlug: string, id: string, o: Authed) =>
      request<{ sent: boolean }>("POST", `/projects/${seg(projectSlug)}/alerts/channels/${seg(id)}/test`, o),
    listAlertEvents: (projectSlug: string, q: { rule_id?: string; state?: "triggered" | "resolved"; limit?: number; cursor?: string }, o: Authed) =>
      request<{ events: AlertEvent[] | null; next_cursor: string }>("GET", `/projects/${seg(projectSlug)}/alerts/events`, { ...o, query: q }),
    listIncidents: (
      projectSlug: string,
      q: { state?: IncidentState[]; environment?: string; app?: string; rule?: string; from?: string; to?: string; limit?: number; cursor?: string },
      o: Authed,
    ) => request<IncidentList>("GET", `/projects/${seg(projectSlug)}/incidents`, { ...o, query: q }),
    incidentOpenCount: (projectSlug: string, o: Authed) =>
      request<{ open: number }>("GET", `/projects/${seg(projectSlug)}/incidents/open-count`, o),
    getIncident: (projectSlug: string, ref: number, o: Authed) =>
      request<IncidentDetail>("GET", `/projects/${seg(projectSlug)}/incidents/${ref}`, o),
    getIncidentImpact: (projectSlug: string, ref: number, o: Authed) =>
      request<IncidentImpact>("GET", `/projects/${seg(projectSlug)}/incidents/${ref}/impact`, o),
    getIncidentBreakdowns: (projectSlug: string, ref: number, o: Authed) =>
      request<IncidentBreakdowns>("GET", `/projects/${seg(projectSlug)}/incidents/${ref}/breakdowns`, o),
    getIncidentEvidence: (projectSlug: string, ref: number, o: Authed) =>
      request<IncidentEvidence>("GET", `/projects/${seg(projectSlug)}/incidents/${ref}/evidence`, o),
    respondToIncident: (projectSlug: string, ref: number, action: "acknowledge" | "resolve" | "reopen", o: Authed) =>
      request<IncidentDetail>("POST", `/projects/${seg(projectSlug)}/incidents/${ref}/${action}`, o),
    assignIncident: (projectSlug: string, ref: number, userId: string | null, o: Authed) =>
      request<IncidentDetail>("PUT", `/projects/${seg(projectSlug)}/incidents/${ref}/assignee`, { ...o, body: { user_id: userId } }),
    commentOnIncident: (projectSlug: string, ref: number, body: string, o: Authed) =>
      request<IncidentDetail>("POST", `/projects/${seg(projectSlug)}/incidents/${ref}/comments`, { ...o, body: { body } }),
    editIncidentTitle: (projectSlug: string, ref: number, title: string, o: Authed) =>
      request<IncidentDetail>("PUT", `/projects/${seg(projectSlug)}/incidents/${ref}/title`, { ...o, body: { title } }),
    setIncidentCause: (projectSlug: string, ref: number, issueId: string, o: Authed) =>
      request<IncidentDetail>("PUT", `/projects/${seg(projectSlug)}/incidents/${ref}/cause`, { ...o, body: { issue_id: issueId } }),
    setIncidentSeverity: (projectSlug: string, ref: number, severity: IncidentSeverity, o: Authed) =>
      request<IncidentDetail>("PUT", `/projects/${seg(projectSlug)}/incidents/${ref}/severity`, { ...o, body: { severity } }),
    addIncidentLink: (projectSlug: string, ref: number, link: { url: string; title: string }, o: Authed) =>
      request<{ links: ExternalLink[] | null }>("POST", `/projects/${seg(projectSlug)}/incidents/${ref}/links`, { ...o, body: link }),
    removeIncidentLink: (projectSlug: string, ref: number, linkId: string, o: Authed) =>
      request<{ links: ExternalLink[] | null }>("DELETE", `/projects/${seg(projectSlug)}/incidents/${ref}/links/${seg(linkId)}`, o),
    addIssueLink: (projectSlug: string, issueId: string, link: { url: string; title: string }, o: Authed) =>
      request<{ links: ExternalLink[] | null }>("POST", `/projects/${seg(projectSlug)}/issues/${seg(issueId)}/links`, { ...o, body: link }),
    removeIssueLink: (projectSlug: string, issueId: string, linkId: string, o: Authed) =>
      request<{ links: ExternalLink[] | null }>("DELETE", `/projects/${seg(projectSlug)}/issues/${seg(issueId)}/links/${seg(linkId)}`, o),
    incidentAssignees: (projectSlug: string, o: Authed) =>
      request<{ members: { user_id: string; name: string }[] | null }>("GET", `/projects/${seg(projectSlug)}/incidents/assignees`, o),
    trace: (projectSlug: string, traceId: string, o: Authed) => request<TraceRead>("GET", `/traces/${seg(traceId)}`, { ...o, query: { project: projectSlug } }),
    /** `start` is about when the trace started; without it every stored day is read. */
    traceSummary: (projectSlug: string, traceId: string, start: string | undefined, o: Authed) =>
      request<TraceSummary>("GET", `/traces/${seg(traceId)}/summary`, { ...o, query: { project: projectSlug, start: start || undefined } }),
    lightTrace: (projectSlug: string, traceId: string, start: string | undefined, o: Authed) =>
      request<LightTrace>("GET", `/traces/${seg(traceId)}/spans`, { ...o, query: { project: projectSlug, start: start || undefined } }),
    traceSpan: (projectSlug: string, traceId: string, spanId: string, start: string | undefined, o: Authed) =>
      request<TraceSpanRead>("GET", `/traces/${seg(traceId)}/spans/${seg(spanId)}`, { ...o, query: { project: projectSlug, start: start || undefined } }),
    traces: (projectSlug: string, q: TraceFilterParams & { sort?: "latest" | "slowest"; limit?: number; offset?: number; cursor?: string }, o: Authed) =>
      request<Traces>("GET", "/traces", { ...o, query: { project: projectSlug, ...q } }),
    traceHistogram: (projectSlug: string, q: TraceFilterParams, o: Authed) => request<TraceHistogram>("GET", "/traces/histogram", { ...o, query: { project: projectSlug, ...q } }),
    traceShapes: (projectSlug: string, q: Pick<TraceFilterParams, "range" | "from" | "to" | "env"> & { trace_id: string[]; max_spans?: number }, o: Authed) =>
      request<{ traces: TraceShape[] | null }>("GET", "/traces/shapes", { ...o, query: { project: projectSlug, ...q } }),
    spanList: (projectSlug: string, q: SpanFilterParams & { sort?: "latest" | "slowest"; limit?: number; cursor?: string }, o: Authed) =>
      request<SpanList>("GET", "/spans", { ...o, query: { project: projectSlug, ...q } }),
    spanTimeline: (projectSlug: string, q: SpanFilterParams, o: Authed) => request<SpanTimeline>("GET", "/spans/timeline", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /spans/attributes`: the attribute keys of the matching stored spans, or with `key` its values, the most spans first. */
    spanAttributes: (projectSlug: string, q: SpanFilterParams & { key?: string; q?: string; limit?: number }, o: Authed) =>
      request<SpanAttributes>("GET", "/spans/attributes", { ...o, query: { project: projectSlug, ...q } }),
    traceTimeline: (projectSlug: string, q: TraceFilterParams, o: Authed) => request<TraceTimeline>("GET", "/traces/timeline", { ...o, query: { project: projectSlug, ...q } }),
    traceFacet: (projectSlug: string, q: TraceFilterParams & { field: TraceFacetField; q?: string; limit?: number }, o: Authed) =>
      request<TraceFacet>("GET", "/traces/facets", { ...o, query: { project: projectSlug, ...q } }),
    spanSearch: (
      projectSlug: string,
      q: {
        range?: QueryRange;
        env?: string;
        from?: string;
        to?: string;
        app?: string;
        name?: string;
        span_kind?: string;
        dep_kind?: DependencyKind;
        dep_system?: string;
        dep_target?: string;
        dep_operation?: string;
        status?: "ok" | "error";
        min_duration_ms?: number;
        sort?: "slowest" | "latest";
        limit?: number;
      },
      o: Authed,
    ) => request<SpanSearch>("GET", "/traces/spans", { ...o, query: { project: projectSlug, ...q } }),
    dependencies: (
      projectSlug: string,
      q: { range?: QueryRange; env?: string; from?: string; to?: string; app?: string; method?: string; path?: string; kind?: DependencyKind },
      o: Authed,
    ) => request<Dependencies>("GET", "/dependencies", { ...o, query: { project: projectSlug, ...q } }),
    dependencySpans: (
      projectSlug: string,
      q: {
        range?: QueryRange;
        env?: string;
        from?: string;
        to?: string;
        app?: string;
        method?: string;
        path?: string;
        kind: DependencyKind;
        system?: string;
        target?: string;
        has_target?: boolean;
        operation?: string;
        status?: "ok" | "error";
        sort?: "slowest" | "latest";
        limit?: number;
      },
      o: Authed,
    ) => request<DependencySpans>("GET", "/dependencies/spans", { ...o, query: { project: projectSlug, ...q } }),
    dependencyStatusCodes: (projectSlug: string, q: DependencyScopeQuery & Omit<DependencyFilterQuery, "kind">, o: Authed) =>
      request<DependencyStatusCodes>("GET", "/dependencies/status-codes", { ...o, query: { project: projectSlug, ...q } }),
    dependencyTimeseries: (projectSlug: string, q: DependencyScopeQuery & DependencyFilterQuery, o: Authed) =>
      request<DependencyTimeseries>("GET", "/dependencies/timeseries", { ...o, query: { project: projectSlug, ...q } }),
    dependencyEndpoints: (projectSlug: string, q: DependencyScopeQuery & DependencyFilterQuery & { limit?: number }, o: Authed) =>
      request<DependencyEndpoints>("GET", "/dependencies/endpoints", { ...o, query: { project: projectSlug, ...q } }),
    dependencyApps: (projectSlug: string, q: Omit<DependencyScopeQuery, "app">, o: Authed) =>
      request<DependencyApps>("GET", "/dependencies/apps", { ...o, query: { project: projectSlug, ...q } }),
    dependencyConsumers: (projectSlug: string, q: DependencyScopeQuery & DependencyFilterQuery & { limit?: number }, o: Authed) =>
      request<DependencyConsumers>("GET", "/dependencies/consumers", { ...o, query: { project: projectSlug, ...q } }),
    dependencyLatency: (projectSlug: string, q: DependencyScopeQuery & { kind?: DependencyKind }, o: Authed) =>
      request<DependencyLatency>("GET", "/dependencies/latency", { ...o, query: { project: projectSlug, ...q } }),
    spanStats: (projectSlug: string, q: DependencyScopeQuery & { kind?: string; q?: string; sort?: SpanStatsSort; limit?: number }, o: Authed) =>
      request<SpanStats>("GET", "/traces/span-stats", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /logs` (ADR 0025): the application logs of a window, newest first. */
    logs: (projectSlug: string, q: LogsFilter & { attr?: readonly string[]; cursor?: string; limit?: number }, o: Authed) =>
      request<LogList>("GET", "/logs", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /logs/timeline` (ADR 0025): the filtered logs per bucket and level. */
    logTimeline: (projectSlug: string, q: LogsFilter, o: Authed) =>
      request<LogTimeline>("GET", "/logs/timeline", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /logs/facets` (ADR 0025): the filtered logs per value of `field`, its own conditions left out. */
    logFacets: (projectSlug: string, q: LogsFilter & { field: string; limit?: number; search?: string }, o: Authed) =>
      request<LogFacets>("GET", "/logs/facets", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /logs/fields` (ADR 0025): the attribute keys of the project's logs, most seen first. */
    logFields: (projectSlug: string, q: { app?: string; search?: string; limit?: number }, o: Authed) =>
      request<LogFields>("GET", "/logs/fields", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /logs/patterns` (ADR 0025): the filtered logs grouped by template or normalised message. */
    logPatterns: (projectSlug: string, q: LogsFilter & { limit?: number }, o: Authed) =>
      request<LogPatterns>("GET", "/logs/patterns", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /logs/{id}` (ADR 0025): one log, every attribute, and the request it was written in. */
    getLog: (projectSlug: string, id: string, o: Authed) =>
      request<LogDetail>("GET", `/logs/${encodeURIComponent(id)}`, { ...o, query: { project: projectSlug } }),
    /** `GET /rum/replays`: one page of the session replays in a window, the latest started first unless `sort` says otherwise. */
    rumReplays: (
      projectSlug: string,
      q: { range?: QueryRange; env?: string; app?: string; from?: string; to?: string; sort?: "started" | "duration" | "errors"; limit?: number; offset?: number; click?: string; console?: string; console_level?: string },
      o: Authed,
    ) => request<RumReplays>("GET", "/rum/replays", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /rum/overview` (ADR 0019): sessions, page views, errors, p75 vitals and score, sessions over time, and the pages to fix first. */
    rumOverview: (projectSlug: string, q: { range?: QueryRange; env?: string; app?: string; from?: string; to?: string }, o: Authed) =>
      request<RumOverview>("GET", "/rum/overview", { ...o, query: { project: projectSlug, ...q } }),
    /** `GET /rum/replays/{session_id}`: one recording, its segment index and its session's events. */
    rumReplay: (projectSlug: string, sessionId: string, o: Authed) =>
      request<RumReplayDetail>("GET", `/rum/replays/${encodeURIComponent(sessionId)}`, { ...o, query: { project: projectSlug } }),
    /** `GET /rum/replays/{session_id}/segments`: recorder events from segment `from` on. */
    rumReplaySegments: (projectSlug: string, sessionId: string, q: { from?: number; limit?: number }, o: Authed) =>
      request<RumReplaySegmentsPage>("GET", `/rum/replays/${encodeURIComponent(sessionId)}/segments`, {
        ...o,
        query: { project: projectSlug, ...q },
      }),
    listConsumers: (
      projectSlug: string,
      q: {
        range?: QueryRange;
        env?: string;
        app?: string;
        method?: string;
        path?: string;
        path_contains?: string;
        status?: string;
        group?: string;
        group_contains?: string;
        search?: string;
        sort?: ConsumerListSortKey;
        limit?: number;
        offset?: number;
        from?: string;
        to?: string;
        /** Also read each consumer's database and outbound HTTP time per request, from its requests' dependency summaries. */
        deps?: boolean;
      },
      o: Authed,
    ) => request<ConsumersList>("GET", "/consumers", { ...o, query: { project: projectSlug, ...q } }),
    getConsumer: (projectSlug: string, consumerId: string, q: { range?: QueryRange; env?: string; limit?: number; offset?: number; from?: string; to?: string }, o: Authed) =>
      request<ConsumerDetail>("GET", `/consumers/${seg(consumerId)}`, { ...o, query: { project: projectSlug, ...q } }),
    listConsumerGroupTraffic: (
      projectSlug: string,
      q: { range?: QueryRange; env?: string; search?: string; sort?: GroupSortKey; limit?: number; offset?: number; from?: string; to?: string },
      o: Authed,
    ) => request<ConsumerGroupsTraffic>("GET", "/consumer-groups", { ...o, query: { project: projectSlug, ...q } }),
    listAnonymousCallers: (projectSlug: string, q: { range?: QueryRange; env?: string; limit?: number; from?: string; to?: string }, o: Authed) =>
      request<AnonymousCallers>("GET", "/anonymous-callers", { ...o, query: { project: projectSlug, ...q } }),

    listIssues: (projectSlug: string, q: { range?: IssueRange; env?: string; status?: string; source?: "exception" | "response" | "performance"; app?: string; sort?: "last_seen" | "occurrences"; limit?: number }, o: Authed) =>
      request<IssueList>("GET", "/issues", { ...o, query: { project: projectSlug, ...q } }),
    getIssue: (projectSlug: string, issueId: string, q: { range?: IssueRange; env?: string }, o: Authed) =>
      request<IssueDetail>("GET", `/issues/${seg(issueId)}`, { ...o, query: { project: projectSlug, ...q } }),

    setIssueStatus: (
      projectSlug: string,
      issueId: string,
      status: IssueSummary["status"],
      o: Authed,
      resolve?: { resolution: "now" | "next_release" | "in_release" | "in_commit"; release?: string; commit?: string },
    ) => request<IssueSummary>("PUT", `/projects/${seg(projectSlug)}/issues/${seg(issueId)}/status`, { ...o, body: { status, ...resolve } }),

    setServerCaused: (projectSlug: string, body: { app_id: string; fingerprint: string; state: "confirmed" | "rejected" }, o: Authed) =>
      request<IssueSummary>("PUT", `/projects/${seg(projectSlug)}/issues/server-caused`, { ...o, body }),

    // query: suspect commits and the GitHub connection (ADR 0026) ---------------------------
    dismissSuspect: (projectSlug: string, issueId: string, sha: string, o: Authed) =>
      request<{ sha: string }>("POST", `/projects/${seg(projectSlug)}/issues/${seg(issueId)}/suspect/dismiss`, { ...o, body: { sha } }),
    releaseSuspects: (projectSlug: string, releaseId: string, o: Authed) =>
      request<ReleaseSuspects>("GET", `/releases/${seg(releaseId)}/suspects`, { ...o, query: { project: projectSlug } }),
    getRepositoryConnection: (projectSlug: string, o: Authed) =>
      request<RepositoryConnectionState>("GET", `/projects/${seg(projectSlug)}/repository-connection`, o),
    startRepositoryConnection: (projectSlug: string, o: Authed) =>
      request<{ install_url: string }>("POST", `/projects/${seg(projectSlug)}/repository-connection/start`, o),
    deleteRepositoryConnection: (projectSlug: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/repository-connection`, o),

    projectApps: (projectSlug: string, o: Authed) =>
      request<ProjectApps>("GET", "/project", { ...o, query: { project: projectSlug } }),

    // api: app capture policy (#566) and SDK metadata (#598) -------------------------------
    getCapturePolicy: (appId: string, o: Authed) =>
      request<CapturePolicy>("GET", `/apps/${seg(appId)}/capture-policy`, o),
    putCapturePolicy: (appId: string, body: PutCapturePolicyRequest, o: Authed) =>
      request<CapturePolicy>("PUT", `/apps/${seg(appId)}/capture-policy`, { ...o, body }),
    appReports: (appId: string, o: Authed) => request<AppReports>("GET", `/apps/${seg(appId)}/metadata`, o),

    // query: ingest health of an app (#569, #582), read by the ingest health panel (#602) ----
    appIngestStats: (projectSlug: string, appId: string, days: number, o: Authed) =>
      request<AppIngestStats>("GET", `/apps/${seg(appId)}/ingest-stats`, { ...o, query: { project: projectSlug, days } }),
    appHealthStatus: (projectSlug: string, appId: string, o: Authed) =>
      request<AppStatus>("GET", `/apps/${seg(appId)}/status`, { ...o, query: { project: projectSlug } }),
    // query: runtime resources (M7): series (#1123) and restarts / OOM kills (#1126) -------
    appResources: (projectSlug: string, appId: string, q: ResourceQuery, o: Authed) =>
      request<ResourceSeries>("GET", `/apps/${seg(appId)}/resources`, {
        ...o,
        query: {
          project: projectSlug,
          metric: q.metric,
          range: q.range,
          environment: q.environment || undefined,
          instance: q.instance || undefined,
          container: q.container || undefined,
        },
      }),
    instanceEvents: (projectSlug: string, appId: string, q: { range?: QueryRange; environment?: string }, o: Authed) =>
      request<InstanceEvents>("GET", `/apps/${seg(appId)}/instance-events`, {
        ...o,
        query: { project: projectSlug, range: q.range, environment: q.environment || undefined },
      }),
    projectUsage: (projectSlug: string, days: number, o: Authed) =>
      request<ProjectUsage>("GET", `/projects/${seg(projectSlug)}/usage`, { ...o, query: { days } }),

    // query: active HTTP health checks (#608), project settings → Health checks -------------
    listHealthChecks: (projectSlug: string, o: Authed) =>
      request<{ health_checks: HealthCheck[] | null }>("GET", `/projects/${seg(projectSlug)}/alerts/health-checks`, o),
    createHealthCheck: (projectSlug: string, body: CreateHealthCheckRequest, o: Authed) =>
      request<HealthCheck>("POST", `/projects/${seg(projectSlug)}/alerts/health-checks`, { ...o, body }),
    deleteHealthCheck: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/alerts/health-checks/${seg(id)}`, o),
    healthCheckEvents: (projectSlug: string, id: string, limit: number, o: Authed) =>
      request<{ events: HealthCheckEvent[] | null }>("GET", `/projects/${seg(projectSlug)}/alerts/health-checks/${seg(id)}/events`, { ...o, query: { limit } }),

    // query: one endpoint's detail tabs (#571, #572, #573) and its settings (#593) ------------
    endpointRequests: (projectSlug: string, method: string, path: string, q: EndpointQuery, o: Authed) =>
      request<EndpointRequests>("GET", `/endpoints/${seg(method)}/${seg(path)}/requests`, { ...o, query: { project: projectSlug, ...endpointScope(q) } }),
    endpointErrors: (projectSlug: string, method: string, path: string, q: Omit<EndpointQuery, "status">, o: Authed) =>
      request<EndpointErrors>("GET", `/endpoints/${seg(method)}/${seg(path)}/errors`, { ...o, query: { project: projectSlug, ...endpointScope(q) } }),
    endpointLatency: (projectSlug: string, method: string, path: string, q: EndpointQuery, o: Authed) =>
      request<EndpointLatency>("GET", `/endpoints/${seg(method)}/${seg(path)}/latency`, { ...o, query: { project: projectSlug, ...endpointScope(q) } }),
    endpointTransfer: (projectSlug: string, method: string, path: string, q: EndpointQuery, o: Authed) =>
      request<EndpointTransfer>("GET", `/endpoints/${seg(method)}/${seg(path)}/transfer`, { ...o, query: { project: projectSlug, ...endpointScope(q) } }),
    getEndpointSettings: (projectSlug: string, appId: string, method: string, path: string, o: Authed) =>
      request<EndpointSettings>("GET", `/apps/${seg(appId)}/endpoints/${seg(method)}/${seg(path)}/settings`, { ...o, query: { project: projectSlug } }),
    putEndpointSettings: (appId: string, method: string, path: string, body: PutEndpointSettingsRequest, o: Authed) =>
      request<EndpointSettings>("PUT", `/apps/${seg(appId)}/endpoints/${seg(method)}/${seg(path)}/settings`, { ...o, body }),

    // query: the Errors dashboard (#581), read by the Errors page (#594) ---------------------
    errorStatuses: (projectSlug: string, q: TrafficQuery, o: Authed) =>
      request<ErrorStatuses>("GET", "/errors/status", { ...o, query: { project: projectSlug, ...trafficScope(q) } }),
    errorStatus: (projectSlug: string, code: number, q: TrafficQuery, o: Authed) =>
      request<ErrorStatusDetail>("GET", `/errors/status/${seg(String(code))}`, { ...o, query: { project: projectSlug, ...trafficScope(q) } }),
    listErrors: (projectSlug: string, q: TrafficQuery, o: Authed) =>
      request<{ errors: ErrorGroup[] | null }>("GET", "/errors", { ...o, query: { project: projectSlug, ...trafficScope(q) } }),

    // query: the Performance page (#595) ---------------------------------------------------
    trafficLatency: (projectSlug: string, q: TrafficQuery, o: Authed) =>
      request<TrafficLatency>("GET", "/traffic/latency", { ...o, query: { project: projectSlug, ...trafficScope(q) } }),
    getAppSettings: (projectSlug: string, appId: string, o: Authed) =>
      request<AppSettings>("GET", `/apps/${seg(appId)}/settings`, { ...o, query: { project: projectSlug } }),
    putAppSettings: (appId: string, body: { latency_threshold_ms: number | null }, o: Authed) =>
      request<AppSettings>("PUT", `/apps/${seg(appId)}/settings`, { ...o, body }),

    // api: project privacy policy (#562, #599) -------------------------------------------
    getPrivacyPolicy: (projectSlug: string, o: Authed) =>
      request<PrivacyPolicy>("GET", `/projects/${seg(projectSlug)}/privacy-policy`, o),
    putPrivacyPolicy: (projectSlug: string, body: PutPrivacyPolicyRequest, o: Authed) =>
      request<PrivacyPolicy>("PUT", `/projects/${seg(projectSlug)}/privacy-policy`, { ...o, body }),

    // api: project inbound filters -----------------------------------------------------------
    getInboundFilters: (projectSlug: string, o: Authed) =>
      request<InboundFilters>("GET", `/projects/${seg(projectSlug)}/inbound-filters`, o),
    putInboundFilters: (projectSlug: string, body: PutInboundFiltersRequest, o: Authed) =>
      request<InboundFilters>("PUT", `/projects/${seg(projectSlug)}/inbound-filters`, { ...o, body }),

    // query: request log exports (#579) -----------------------------------------------------
    createRequestExport: (projectSlug: string, body: ExportFilterBody, o: Authed) =>
      request<RequestExport>("POST", `/projects/${seg(projectSlug)}/exports`, { ...o, body }),
    getRequestExport: (id: string, o: Authed) => request<RequestExport>("GET", `/exports/${seg(id)}`, o),
    cancelRequestExport: (id: string, o: Authed) => request<RequestExport>("POST", `/exports/${seg(id)}/cancel`, o),

    // api: project API keys ---------------------------------------------------------------
    listApiKeys: (projectSlug: string, o: Authed) =>
      request<ApiKey[]>("GET", `/projects/${seg(projectSlug)}/api-keys`, o),
    createApiKey: (projectSlug: string, body: CreateApiKeyRequest, o: Authed) =>
      request<CreatedApiKey>("POST", `/projects/${seg(projectSlug)}/api-keys`, { ...o, body }),
    revokeApiKey: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/api-keys/${seg(id)}`, o),
    updateApiKeyAccess: (projectSlug: string, id: string, body: UpdateApiKeyAccessRequest, o: Authed) =>
      request<ApiKey>("PUT", `/projects/${seg(projectSlug)}/api-keys/${seg(id)}/access`, { ...o, body }),
    rotateApiKey: (projectSlug: string, id: string, overlap: RotateOverlap, o: Authed) =>
      request<RotatedApiKey>("POST", `/projects/${seg(projectSlug)}/api-keys/${seg(id)}/rotate`, { ...o, body: { overlap } }),

    // api: project access (#753 D1-D4) -------------------------------------------------------
    projectAccess: (projectSlug: string, q: ProjectAccessQuery, o: Authed) =>
      request<ProjectAccess>("GET", `/projects/${seg(projectSlug)}/access`, { ...o, query: compact(q) }),
    setProjectMember: (projectSlug: string, userId: string, role: ProjectRole, o: Authed) =>
      request<AccessMember>("PUT", `/projects/${seg(projectSlug)}/members/${seg(userId)}`, { ...o, body: { role } }),
    removeProjectMember: (projectSlug: string, userId: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/members/${seg(userId)}`, o),
    /** With `dryRun` it only reports how many people would lose access and changes nothing. */
    setDefaultAccess: (projectSlug: string, defaultAccess: DefaultAccess, opts: { dryRun?: boolean }, o: Authed) =>
      request<DefaultAccessChange>("PATCH", `/projects/${seg(projectSlug)}/access`, {
        ...o,
        body: { default_access: defaultAccess },
        query: opts.dryRun ? { dry_run: true } : undefined,
      }),
    /** Pending org invitations that carry a role on the project. */
    projectInvitations: (projectSlug: string, o: Authed) =>
      request<Invitation[] | null>("GET", `/projects/${seg(projectSlug)}/invitations`, o),

    // api: the audit log of an organization or a project (#753 D7) ----------------------------
    listAuditEvents: (scope: AuditScope, q: AuditQuery, o: Authed) =>
      request<AuditEvents>("GET", `${auditBase(scope)}/audit-events`, { ...o, query: compact(q) }),
    auditActions: (scope: AuditScope, o: Authed) =>
      request<{ actions: AuditAction[] | null }>("GET", `${auditBase(scope)}/audit-events/actions`, o),
    /**
     * The backend URL of the CSV export with these filters. It needs the user's Bearer token, so a
     * server route fetches it and streams the file; the browser never sees this URL.
     */
    auditExportUrl: (scope: AuditScope, filters: AuditFilters = {}) =>
      buildUrl(config.baseUrl, `${auditBase(scope)}/audit-events/export`, { ...compact(filters), format: "csv" }),

    // api: the project's apps, created by SDKs or in the dashboard ---------------------------
    listManagedApps: (projectSlug: string, o: Authed) =>
      request<{ apps: ManagedApp[] | null }>("GET", `/projects/${seg(projectSlug)}/apps`, o),
    renameApp: (projectSlug: string, id: string, name: string, o: Authed) =>
      request<void>("PATCH", `/projects/${seg(projectSlug)}/apps/${seg(id)}`, { ...o, body: { name } }),
    archiveApp: (projectSlug: string, id: string, o: Authed) =>
      request<void>("POST", `/projects/${seg(projectSlug)}/apps/${seg(id)}/archive`, o),
    restoreApp: (projectSlug: string, id: string, o: Authed) =>
      request<void>("POST", `/projects/${seg(projectSlug)}/apps/${seg(id)}/restore`, o),
    acknowledgeApp: (projectSlug: string, id: string, o: Authed) =>
      request<void>("POST", `/projects/${seg(projectSlug)}/apps/${seg(id)}/acknowledge`, o),
    mergeApp: (projectSlug: string, id: string, into: string, o: Authed) =>
      request<void>("POST", `/projects/${seg(projectSlug)}/apps/${seg(id)}/merge`, { ...o, body: { into } }),
    deleteApp: (projectSlug: string, id: string, o: Authed) =>
      request<void>("DELETE", `/projects/${seg(projectSlug)}/apps/${seg(id)}`, o),
    appRejections: (projectSlug: string, days: number, o: Authed) =>
      request<AppRejections>("GET", `/projects/${seg(projectSlug)}/app-rejections`, { ...o, query: { days } }),

    // api: project settings (#805): danger zone, environments, retention (updateProject above) --
    /** `confirm` is the slug the user typed; anything else answers `confirmation_mismatch`. */
    deleteProject: (projectSlug: string, confirm: string, o: Authed) =>
      request<DeletedProject>("DELETE", `/projects/${seg(projectSlug)}`, { ...o, body: { confirm } }),
    /** The slug rename of #794 (D9): the old slug redirects and stays reserved for 30 days. */
    renameProject: (projectSlug: string, slug: string, o: Authed) =>
      request<ProjectDetail>("POST", `/projects/${seg(projectSlug)}/rename`, { ...o, body: { slug } }),
    pauseProject: (projectSlug: string, o: Authed) =>
      request<ProjectDetail>("POST", `/projects/${seg(projectSlug)}/pause`, o),
    resumeProject: (projectSlug: string, o: Authed) =>
      request<ProjectDetail>("POST", `/projects/${seg(projectSlug)}/resume`, o),
    listDeletedProjects: (orgSlug: string, o: Authed) =>
      request<DeletedProject[] | null>("GET", `/orgs/${seg(orgSlug)}/projects/deleted`, o),
    restoreProject: (orgSlug: string, id: string, o: Authed) =>
      request<ProjectDetail>("POST", `/orgs/${seg(orgSlug)}/projects/${seg(id)}/restore`, o),
    listEnvironments: (projectSlug: string, o: Authed) =>
      request<EnvironmentsList>("GET", `/projects/${seg(projectSlug)}/environments`, o),
    addEnvironment: (projectSlug: string, name: string, o: Authed) =>
      request<ProjectDetail>("POST", `/projects/${seg(projectSlug)}/environments`, { ...o, body: { name } }),
    updateEnvironment: (projectSlug: string, name: string, body: UpdateEnvironmentRequest, o: Authed) =>
      request<Environment>("PATCH", `/projects/${seg(projectSlug)}/environments/${seg(name)}`, { ...o, body }),
    /** The named environments go first in this order; the others follow in their current order. */
    reorderEnvironments: (projectSlug: string, names: string[], o: Authed) =>
      request<EnvironmentsList>("PUT", `/projects/${seg(projectSlug)}/environments/order`, { ...o, body: { names } }),
    /** `environment_in_use` (409) when it has data, a pinned key or a health check: hide it instead. */
    removeEnvironment: (projectSlug: string, name: string, o: Authed) =>
      request<ProjectDetail>("DELETE", `/projects/${seg(projectSlug)}/environments/${seg(name)}`, o),
    projectRetention: (projectSlug: string, o: Authed) =>
      request<Retention>("GET", `/projects/${seg(projectSlug)}/retention`, o),
  };
}

export type IdentityClient = ReturnType<typeof createClient>;

let shared: IdentityClient | undefined;

/** The app-wide client, configured from `APILENS_API_URL` on first use. */
export function identity(): IdentityClient {
  shared ??= createClient({ baseUrl: env().apiUrl });
  return shared;
}
