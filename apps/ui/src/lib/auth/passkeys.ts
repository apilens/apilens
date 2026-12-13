// Passkey sign-in (#319). Every entry point shares one ceremony:
//
//   - `mediation: "optional"`, the browser's passkey sheet: sign-in's Continue for an account
//     this device last signed in to with a passkey, its "Passkey" button, and the code screen's
//     "Use a passkey instead";
//   - `uiMode: "immediate"` (Chrome 149+, Immediate UI mode): Continue for any other typed
//     address checks whether a passkey is stored on this device. The browser shows its dialog
//     only when one is; otherwise it refuses at once with no UI and the page emails the code.
//     It needs a click, an empty `allowCredentials` and no AbortSignal;
//   - on mount: `mediation: "conditional"`, passkeys offered in the email field's autofill
//     (`autoComplete="username webauthn"`). The page cancels it with an AbortController before
//     any other method starts (only one WebAuthn request may be pending).
//
// Ceremony: `POST /api/auth/passkeys/login/options` → `navigator.credentials.get()` →
// `POST /api/auth/passkeys/login/verify` (sets the session cookie) → `{ok: true, next}`.
//
// Client-safe: no server imports. Browser APIs are passed in (`env`) so tests can fake them.

export type PasskeyMediation = "optional" | "conditional" | "immediate";

/**
 * `email`: the signed-in account, when the server said (a discoverable passkey names no one up
 * front). A failure's `email` is the passkey's account where the server named it
 * (`passkey_account_mismatch`, `sso_required`); `startUrl` where SSO starts (`sso_required`).
 */
export type PasskeyResult =
  | { ok: true; next: string; email?: string; onDevice?: boolean }
  | { ok: false; code: string; email?: string; startUrl?: string };

/** `code` of a passkey that verified for another account than the typed one (K6). */
export const PASSKEY_ACCOUNT_MISMATCH = "passkey_account_mismatch";

/** `code` of a ceremony the user (or the page, via the AbortSignal) cancelled. Never shown. */
export const PASSKEY_CANCELLED = "cancelled";

/**
 * `code` of an immediate request the browser refused: no passkey stored on this device, the
 * dialog dismissed, a private window, or no click to go with it. The browser does not say which,
 * on purpose, so every one of them means "email the code". Never shown.
 */
export const PASSKEY_NOT_HERE = "passkey_not_here";

/** The browser surface used here; defaults to the real `window`. */
export interface PasskeyEnv {
  fetch: typeof fetch;
  credentials?: Pick<CredentialsContainer, "get">;
  PublicKeyCredential?: PublicKeyCredentialStatics;
}

/** The static side of `PublicKeyCredential` this module touches (all optional: older browsers). */
export interface PublicKeyCredentialStatics {
  isConditionalMediationAvailable?: () => Promise<boolean>;
  parseRequestOptionsFromJSON?: (json: unknown) => PublicKeyCredentialRequestOptions;
  /** WebAuthn Level 3: what the browser supports; `immediateGet` is Immediate UI mode. */
  getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
  /** WebAuthn Signal API (Chrome 132+): tells the passkey provider a credential is gone. */
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
}

function browserEnv(): PasskeyEnv {
  const w = typeof window === "undefined" ? undefined : window;
  return {
    fetch: (...args) => fetch(...args),
    credentials: w?.navigator?.credentials,
    PublicKeyCredential: w?.PublicKeyCredential as unknown as PublicKeyCredentialStatics | undefined,
  };
}

/** True when this browser can run a WebAuthn assertion at all (the button is hidden otherwise). */
export function passkeysSupported(env: Partial<PasskeyEnv> = browserEnv()): boolean {
  return typeof env.PublicKeyCredential === "function" && typeof env.credentials?.get === "function";
}

/** True when passkeys can be offered in the email field's autofill (conditional mediation). */
export async function conditionalMediationAvailable(env: Partial<PasskeyEnv> = browserEnv()): Promise<boolean> {
  if (!passkeysSupported(env)) return false;
  const check = env.PublicKeyCredential?.isConditionalMediationAvailable;
  if (typeof check !== "function") return false;
  try {
    return (await check.call(env.PublicKeyCredential)) === true;
  } catch {
    return false;
  }
}

/**
 * True when Continue can check this device for a passkey without showing anything when there is
 * none (Immediate UI mode, `immediateGet`). A browser without it would ignore `uiMode` and open
 * the full passkey sheet, so it is never used unless the browser says so.
 */
export async function immediatePasskeysAvailable(env: Partial<PasskeyEnv> = browserEnv()): Promise<boolean> {
  if (!passkeysSupported(env)) return false;
  const caps = env.PublicKeyCredential?.getClientCapabilities;
  if (typeof caps !== "function") return false;
  try {
    return (await caps.call(env.PublicKeyCredential))?.immediateGet === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// base64url <-> bytes (WebAuthn JSON encodes every binary field as unpadded base64url)

export function fromBase64Url(value: string): ArrayBuffer {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export function toBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Turns identity's `options.publicKey` (JSON) into `PublicKeyCredentialRequestOptions`. Uses the
 * browser's own parser when it has one, else decodes the binary fields by hand (Safari < 18.4).
 */
export function requestOptionsFromJSON(
  publicKey: Json,
  statics: PublicKeyCredentialStatics | undefined,
): PublicKeyCredentialRequestOptions {
  if (typeof statics?.parseRequestOptionsFromJSON === "function") {
    return statics.parseRequestOptionsFromJSON.call(statics, publicKey);
  }
  const { challenge, allowCredentials, ...rest } = publicKey;
  if (typeof challenge !== "string") throw new TypeError("options.publicKey.challenge");
  const options = { ...rest, challenge: fromBase64Url(challenge) } as PublicKeyCredentialRequestOptions;
  if (Array.isArray(allowCredentials)) {
    options.allowCredentials = allowCredentials.filter(isObject).map((c) => ({
      ...(c as unknown as PublicKeyCredentialDescriptor),
      id: fromBase64Url(String(c.id)),
    }));
  }
  return options;
}

/** `PublicKeyCredential.toJSON()` for an assertion, with a manual fallback for older browsers. */
export function assertionToJSON(credential: PublicKeyCredential): Json {
  const withJSON = credential as PublicKeyCredential & { toJSON?: () => unknown };
  if (typeof withJSON.toJSON === "function") {
    const json = withJSON.toJSON.call(credential);
    if (isObject(json)) return json;
  }
  const r = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    response: {
      clientDataJSON: toBase64Url(r.clientDataJSON),
      authenticatorData: toBase64Url(r.authenticatorData),
      signature: toBase64Url(r.signature),
      userHandle: r.userHandle ? toBase64Url(r.userHandle) : undefined,
    },
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
  };
}

async function post(env: PasskeyEnv, path: string, body: Json, signal?: AbortSignal): Promise<{ status: number; data: Json }> {
  const res = await env.fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
    signal,
  });
  let data: Json = {};
  try {
    const parsed: unknown = await res.json();
    if (isObject(parsed)) data = parsed;
  } catch {
    // Not JSON (a proxy error page): the status decides the code below.
  }
  return { status: res.status, data };
}

const failed = (status: number, data: Json): Extract<PasskeyResult, { ok: false }> => {
  const out: Extract<PasskeyResult, { ok: false }> = {
    ok: false,
    code: typeof data.code === "string" ? data.code : status >= 500 ? "server_error" : "unknown_error",
  };
  if (typeof data.email === "string" && data.email.includes("@")) out.email = data.email;
  if (typeof data.start_url === "string" && data.start_url) out.startUrl = data.start_url;
  return out;
};

/** The success of a verify or confirm answer, or null. */
function signedInAnswer(status: number, data: Json): Extract<PasskeyResult, { ok: true }> | null {
  if (status >= 300 || data.ok !== true || !sameOrigin(data.next)) return null;
  const signedInAs = data.email;
  return typeof signedInAs === "string" && signedInAs.includes("@") ? { ok: true, next: data.next, email: signedInAs } : { ok: true, next: data.next };
}

const sameOrigin = (next: unknown): next is string =>
  typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\");

const isAbort = (err: unknown, signal?: AbortSignal) =>
  signal?.aborted === true ||
  (err instanceof DOMException && (err.name === "AbortError" || err.name === "NotAllowedError"));

/**
 * Runs one passkey sign-in. `email` (optional) narrows the browser's choice to that account's
 * passkeys; `next` is where to land; `remember` asks for a session length other than the
 * default. `verifyPath` sends the assertion somewhere other than the sign-in route (the
 * two-factor step's own, which also ends its pending sign-in). `typed` is the address typed on
 * the page: a passkey of another account then answers `passkey_account_mismatch` with that
 * account's `email` and signs no one in until `confirmPasskeyAccount()`. Never throws: a
 * dismissed sheet or an aborted `signal` is `{ok: false, code: "cancelled"}`, transport failures
 * are `network_error`.
 */
export async function signInWithPasskey(
  input: {
    mediation: PasskeyMediation;
    signal?: AbortSignal;
    email?: string;
    next?: string;
    remember?: boolean;
    verifyPath?: string;
    typed?: string;
  },
  env: PasskeyEnv = browserEnv(),
): Promise<PasskeyResult> {
  const { mediation } = input;
  const immediate = mediation === "immediate";
  // Immediate UI mode takes no AbortSignal: the browser's dialog cannot be dismissed by the page.
  const signal = immediate ? undefined : input.signal;
  if (!passkeysSupported(env)) return { ok: false, code: "unsupported" };
  try {
    // Immediate UI mode refuses a non-empty `allowCredentials`: the request stays discoverable.
    const email = immediate ? undefined : input.email?.trim();
    const started = await post(env, "/api/auth/passkeys/login/options", email ? { email } : {}, signal);
    const { challenge_id: challengeId, options } = started.data;
    if (started.status >= 300 || started.data.ok !== true) return failed(started.status, started.data);
    if (typeof challengeId !== "string" || !isObject(options) || !isObject(options.publicKey)) {
      return { ok: false, code: "server_error" };
    }

    let publicKey: PublicKeyCredentialRequestOptions;
    try {
      publicKey = requestOptionsFromJSON(options.publicKey, env.PublicKeyCredential);
    } catch {
      return { ok: false, code: "server_error" };
    }
    const request: CredentialRequestOptions & { uiMode?: "immediate" } = immediate
      ? { publicKey: { ...publicKey, allowCredentials: [] }, uiMode: "immediate" }
      : { publicKey, mediation, signal };
    const credential = (await env.credentials!.get(request)) as PublicKeyCredential | null;
    if (!credential) return { ok: false, code: immediate ? PASSKEY_NOT_HERE : PASSKEY_CANCELLED };

    const body: Json = { challenge_id: challengeId, credential: assertionToJSON(credential) };
    if (input.next) body.next = input.next;
    if (input.remember !== undefined) body.remember = input.remember;
    const typed = input.typed?.trim();
    if (typed) body.email = typed;
    const verified = await post(env, input.verifyPath ?? "/api/auth/passkeys/login/verify", body, signal);
    const done = signedInAnswer(verified.status, verified.data);
    // "platform": the passkey is stored on this device; a phone (QR) or a security key is not.
    if (done) return { ...done, onDevice: credential.authenticatorAttachment === "platform" };
    const result = failed(verified.status, verified.data);
    // A passkey the server no longer knows (deleted from the account) still sits on the device:
    // ask the provider to drop it so it stops being offered. Best effort, never awaited.
    const rpId = options.publicKey.rpId;
    if (result.code === "passkey_unknown" && typeof rpId === "string") {
      try {
        void env.PublicKeyCredential?.signalUnknownCredential?.({ rpId, credentialId: credential.id })?.catch(() => {});
      } catch {
        // Older browsers: nothing to signal.
      }
    }
    return result;
  } catch (err) {
    // No passkey here, dismissed, private window: the browser says only "not allowed".
    if (immediate && err instanceof DOMException && err.name === "NotAllowedError") return { ok: false, code: PASSKEY_NOT_HERE };
    if (isAbort(err, signal)) return { ok: false, code: PASSKEY_CANCELLED };
    // An autofill request the browser refused before anyone picked a passkey is no news to
    // someone who has not done anything yet: treat it as cancelled, so nothing is shown.
    if (mediation === "conditional" && err instanceof DOMException) return { ok: false, code: PASSKEY_CANCELLED };
    if (err instanceof TypeError) return { ok: false, code: "network_error" };
    return { ok: false, code: "passkey_failed" };
  }
}

/**
 * "Continue as …" after `passkey_account_mismatch` (K6): signs in the passkey's account, parked
 * by the verify route. Never throws; an expired or used confirmation is `invalid_token`.
 */
export async function confirmPasskeyAccount(env: Pick<PasskeyEnv, "fetch"> = browserEnv()): Promise<PasskeyResult> {
  try {
    const res = await post(env as PasskeyEnv, "/api/auth/passkeys/login/confirm", {});
    return signedInAnswer(res.status, res.data) ?? failed(res.status, res.data);
  } catch (err) {
    return { ok: false, code: err instanceof TypeError ? "network_error" : "server_error" };
  }
}

/** User-facing copy for a failed `signInWithPasskey`, or `null` when nothing should be shown. */
export function passkeyError(code: string): string | null {
  switch (code) {
    case PASSKEY_CANCELLED:
    case "unsupported":
      return null;
    case "passkey_unknown":
      return "No passkey for this account on this device. Use your email instead.";
    case "passkey_failed":
      return "That passkey didn’t work. Try again or use your email instead.";
    case "rate_limited":
      return "Too many attempts. Try again in a moment.";
    case "network_error":
      return "Couldn’t reach APILens. Check your connection and try again.";
    case "sso_required":
      return "Your organization requires single sign-on, so a passkey can’t be used for this account.";
    case "invalid_token":
      return "That sign-in timed out. Try the passkey again.";
    default:
      return "Couldn’t sign in with a passkey right now. Try again or use your email instead.";
  }
}
