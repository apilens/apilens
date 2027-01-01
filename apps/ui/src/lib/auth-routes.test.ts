// Integration tests for the `/api/auth/*` Route Handlers against a mocked identity server: a real
// HTTP server on a random port that APILENS_API_URL points at, so the handlers exercise the whole
// path (validation, identity client, cookie sealing) with no stubbed fetch.
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { unwrapSignInStart } from "./sign-in-start-href";

const PUBLIC_URL = "http://ui.apilens.test";
const SECRET = "x".repeat(48);
const ACCESS = "eyJhbGciOiJSUzI1NiJ9.ACCESS-TOKEN-SECRET.sig";
const REFRESH = "rt_REFRESH-TOKEN-SECRET";
const PRE_AUTH = "pat_PRE-AUTH-TOKEN-SECRET";
const PENDING_PASSKEY = "ppt_PASSKEY-CONFIRM-SECRET";
const TOKENS = [ACCESS, REFRESH, PRE_AUTH, PENDING_PASSKEY];

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

let server: Server;
let seen: Seen[] = [];
let replies: Record<string, (req: Seen) => Reply> = {};

const USER = {
  id: "usr_1",
  email: "ada@example.com",
  email_verified: true,
  name: "Ada",
  avatar_url: null,
  preferences: {},
  onboarding: { step: null, completed: true },
  created_at: "2026-11-01T00:00:00Z",
};
const BUNDLE = { access_token: ACCESS, refresh_token: REFRESH, expires_in: 900, user: USER, next: null };

function handle(req: IncomingMessage, res: ServerResponse) {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const entry: Seen = {
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    seen.push(entry);
    const reply = replies[`${entry.method} ${entry.path}`]?.(entry) ?? {
      status: 404,
      body: { status: 404, title: "Not Found", code: "not_found" },
    };
    const json = reply.status >= 400 ? "application/problem+json" : "application/json";
    res.writeHead(reply.status, { "content-type": json, ...reply.headers });
    res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  });
}

type Handler = (req: NextRequest) => Promise<Response>;
let routes: Record<string, Handler>;
let session: typeof import("./session");
let lib: typeof import("./auth-routes");

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  process.env.APILENS_API_URL = `http://127.0.0.1:${port}`;
  process.env.SESSION_SECRET = SECRET;
  process.env.APILENS_PUBLIC_URL = PUBLIC_URL;

  session = await import("./session");
  lib = await import("./auth-routes");
  routes = {
    "email/start": (await import("@/app/api/auth/email/start/route")).POST,
    "email/verify": (await import("@/app/api/auth/email/verify/route")).POST,
    "email/verify-link": (await import("@/app/api/auth/email/verify-link/route")).POST,
    handoff: (await import("@/app/api/auth/handoff/route")).POST,
    "2fa/exchange": (await import("@/app/api/auth/2fa/exchange/route")).POST,
    "2fa/status": (await import("@/app/api/auth/2fa/status/route")).GET,
    "2fa/passkey": (await import("@/app/api/auth/2fa/passkey/route")).POST,
    "passkeys/login/options": (await import("@/app/api/auth/passkeys/login/options/route")).POST,
    "passkeys/login/verify": (await import("@/app/api/auth/passkeys/login/verify/route")).POST,
    "passkeys/login/confirm": (await import("@/app/api/auth/passkeys/login/confirm/route")).POST,
    logout: (await import("@/app/api/auth/logout/route")).POST,
  };
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  replies = {};
});

const BROWSER_HEADERS = {
  "content-type": "application/json",
  origin: PUBLIC_URL,
  "user-agent": "Mozilla/5.0 (Test) Firefox/140",
  "x-forwarded-for": "203.0.113.7, 10.0.0.1",
};

interface CallInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
}

async function call(route: string, init: CallInit = {}) {
  const headers = new Headers({ ...BROWSER_HEADERS, ...init.headers });
  if (init.cookies) {
    headers.set(
      "cookie",
      Object.entries(init.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; "),
    );
  }
  const req = new NextRequest(`${PUBLIC_URL}/api/auth/${route}`, {
    method: init.method ?? "POST",
    headers,
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
  });
  const res = await routes[route](req);
  const text = await res.text();
  return { res, text, json: JSON.parse(text) as Record<string, unknown>, setCookies: res.headers.getSetCookie() };
}

function cookieValue(setCookies: string[], name: string): string | undefined {
  const line = setCookies.find((c) => c.startsWith(`${name}=`));
  return line?.slice(name.length + 1).split(";")[0];
}

function cookieLine(setCookies: string[], name: string): string {
  const line = setCookies.find((c) => c.startsWith(`${name}=`));
  if (!line) throw new Error(`no Set-Cookie for ${name}: ${setCookies.join(" | ")}`);
  return line;
}

function expectNoTokens(text: string) {
  for (const token of TOKENS) expect(text).not.toContain(token);
}

describe("POST /api/auth/email/start", () => {
  it("forwards input and browser headers, answers with the verify page", async () => {
    replies["POST /api/v1/auth/email/start"] = () => ({ status: 200, body: { sent: true, retry_after: 30 } });
    const { res, json } = await call("email/start", {
      body: { email: "ada@example.com", intent: "signup", next: "/acme/endpoints", remember: true },
    });
    expect(res.status).toBe(200);
    expect(json).toEqual({
      ok: true,
      next: "/verify?flow=signup&email=ada%40example.com&next=%2Facme%2Fendpoints",
      retry_after: 30,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].body).toEqual({ email: "ada@example.com", intent: "signup", next: "/acme/endpoints", remember: true });
    expect(seen[0].headers["x-forwarded-for"]).toBe("203.0.113.7, 10.0.0.1");
    expect(seen[0].headers["user-agent"]).toBe("Mozilla/5.0 (Test) Firefox/140");
    expect(seen[0].headers["x-request-id"]).toBeTruthy();
  });

  it("forwards sign up's names, and drops them for sign in", async () => {
    replies["POST /api/v1/auth/email/start"] = () => ({ status: 200, body: { sent: true, retry_after: 30 } });
    await call("email/start", { body: { email: "ada@example.com", intent: "signup", first_name: " Ada ", last_name: "Lovelace" } });
    expect(seen[0].body).toEqual({ email: "ada@example.com", intent: "signup", first_name: "Ada", last_name: "Lovelace", remember: false });
    await call("email/start", { body: { email: "ada@example.com", intent: "signin", first_name: "Ada" } });
    expect(seen[1].body).toEqual({ email: "ada@example.com", intent: "signin", remember: false });
  });

  it("passes identity's 409 account_exists through for sign up", async () => {
    replies["POST /api/v1/auth/email/start"] = () => ({
      status: 409,
      body: { title: "Account exists", status: 409, code: "account_exists" },
    });
    const { res, json } = await call("email/start", { body: { email: "ada@example.com", intent: "signup" } });
    expect(res.status).toBe(409);
    expect(json).toEqual({ ok: false, code: "account_exists" });
  });

  it("drops an off-origin next instead of forwarding it", async () => {
    replies["POST /api/v1/auth/email/start"] = () => ({ status: 200, body: { sent: true, retry_after: 30 } });
    const { json } = await call("email/start", { body: { email: "ada@example.com", next: "//evil.example" } });
    expect(json.next).toBe("/verify?flow=signin&email=ada%40example.com");
    expect((seen[0].body as Record<string, unknown>).next).toBeUndefined();
  });

  it.each([
    [{}, 422, "validation_failed"],
    [{ email: "not-an-email" }, 422, "validation_failed"],
    [{ email: "ada@example.com", intent: "admin" }, 422, "validation_failed"],
    [{ email: "ada@example.com", remember: "yes" }, 422, "validation_failed"],
    ["[1,2]", 400, "bad_request"],
    ["{nope", 400, "bad_request"],
  ])("rejects bad input %j without calling identity", async (body, status, code) => {
    const { res, json } = await call("email/start", { body });
    expect(res.status).toBe(status);
    expect(json).toEqual({ ok: false, code });
    expect(seen).toHaveLength(0);
  });

  it("requires a JSON content type", async () => {
    const { res, json } = await call("email/start", {
      body: "email=ada@example.com",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(415);
    expect(json).toEqual({ ok: false, code: "unsupported_media_type" });
  });

  it("rejects a cross-origin caller", async () => {
    const { res, json } = await call("email/start", {
      body: { email: "ada@example.com" },
      headers: { origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    expect(json).toEqual({ ok: false, code: "forbidden" });
    expect(seen).toHaveLength(0);
  });

  it("passes identity's problem code and Retry-After through", async () => {
    replies["POST /api/v1/auth/email/start"] = () => ({
      status: 429,
      body: { status: 429, title: "Too Many Requests", detail: "slow down", code: "rate_limited" },
      headers: { "retry-after": "42" },
    });
    const { res, json } = await call("email/start", { body: { email: "ada@example.com" } });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(json).toEqual({ ok: false, code: "rate_limited", retry_after: 42 });
  });
});

describe("POST /api/auth/email/verify", () => {
  it("seals the session into an httpOnly cookie and returns only {ok, next}", async () => {
    replies["POST /api/v1/auth/email/verify"] = () => ({ status: 200, body: BUNDLE });
    const before = Math.floor(Date.now() / 1000);
    const { res, text, json, setCookies } = await call("email/verify", {
      body: { email: "ada@example.com", code: "123456", remember: true, next: "/acme/requests" },
    });
    expect(res.status).toBe(200);
    expect(json).toEqual({ ok: true, next: "/acme/requests" });
    expectNoTokens(text);
    expect(seen[0].body).toEqual({ email: "ada@example.com", code: "123456", remember: true });
    expect(seen[0].headers["x-forwarded-for"]).toBe("203.0.113.7, 10.0.0.1");

    const line = cookieLine(setCookies, session.SESSION_COOKIE_NAME);
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=lax/i);
    expect(line).toMatch(/Path=\//);
    expect(line).toMatch(/Max-Age=2592000/);
    expect(line).not.toMatch(/Secure/i); // public URL is http
    expectNoTokens(line);

    const opened = await session.open(cookieValue(setCookies, session.SESSION_COOKIE_NAME), SECRET);
    expect(opened).toMatchObject({ access: ACCESS, refresh: REFRESH, remember: true, uid: "usr_1" });
    expect(opened?.exp).toBeGreaterThanOrEqual(before + 900);
    expect(opened?.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 900);
  });

  it("uses a 24h cookie without remember, and identity's stored next when none is given", async () => {
    replies["POST /api/v1/auth/email/verify"] = () => ({ status: 200, body: { ...BUNDLE, next: "/acme/exceptions" } });
    const { json, setCookies } = await call("email/verify", { body: { email: "ada@example.com", code: "123456" } });
    expect(json).toEqual({ ok: true, next: "/acme/exceptions" });
    expect(cookieLine(setCookies, session.SESSION_COOKIE_NAME)).toMatch(/Max-Age=86400/);
  });

  it("never follows an off-origin next from identity", async () => {
    replies["POST /api/v1/auth/email/verify"] = () => ({ status: 200, body: { ...BUNDLE, next: "https://evil.example" } });
    const { json } = await call("email/verify", { body: { email: "ada@example.com", code: "123456" } });
    expect(json).toEqual({ ok: true, next: "/" });
  });

  it("maps a wrong code to its problem code and sets no cookie", async () => {
    replies["POST /api/v1/auth/email/verify"] = () => ({
      status: 401,
      body: { status: 401, title: "Unauthorized", code: "invalid_code" },
    });
    const { res, json, setCookies } = await call("email/verify", { body: { email: "ada@example.com", code: "000000" } });
    expect(res.status).toBe(401);
    expect(json).toEqual({ ok: false, code: "invalid_code" });
    expect(setCookies).toEqual([]);
  });
});

describe("2FA", () => {
  it("parks the pre-auth token in an httpOnly cookie, then exchanges it for a session", async () => {
    replies["POST /api/v1/auth/email/verify-link"] = () => ({
      status: 200,
      body: { status: "2fa_required", pre_auth_token: PRE_AUTH, next: "/acme/endpoints" },
    });
    const first = await call("email/verify-link", { body: { token: "mlt_abc", remember: true } });
    expect(first.res.status).toBe(200);
    expect(first.json).toEqual({ ok: false, code: "2fa_required", next: "/acme/endpoints" });
    expectNoTokens(first.text);
    expect(cookieValue(first.setCookies, session.SESSION_COOKIE_NAME)).toBeUndefined();
    const preLine = cookieLine(first.setCookies, lib.PRE_AUTH_COOKIE_NAME);
    expect(preLine).toMatch(/HttpOnly/i);
    expect(preLine).toMatch(/Path=\/api\/auth\/2fa/);
    expect(preLine).toMatch(/Max-Age=300/);

    replies["POST /api/v1/auth/2fa/exchange"] = () => ({ status: 200, body: BUNDLE });
    const second = await call("2fa/exchange", {
      body: { code: "654321" },
      cookies: { [lib.PRE_AUTH_COOKIE_NAME]: cookieValue(first.setCookies, lib.PRE_AUTH_COOKIE_NAME) as string },
    });
    expect(second.res.status).toBe(200);
    expect(second.json).toEqual({ ok: true, next: "/acme/endpoints" });
    expectNoTokens(second.text);
    expect(seen.at(-1)?.body).toEqual({ pre_auth_token: PRE_AUTH, code: "654321" });
    expect(seen.at(-1)?.headers["user-agent"]).toBe("Mozilla/5.0 (Test) Firefox/140");

    const opened = await session.open(cookieValue(second.setCookies, session.SESSION_COOKIE_NAME), SECRET);
    expect(opened).toMatchObject({ access: ACCESS, refresh: REFRESH, remember: true });
    expect(cookieLine(second.setCookies, lib.PRE_AUTH_COOKIE_NAME)).toMatch(/Max-Age=0/);
    // The completed factor is a real sign-in: the hint cookie carries the masked address.
    const hint = cookieLine(second.setCookies, "apilens_signed_in") ?? "";
    expect(decodeURIComponent(hint.split(";")[0].split("=")[1])).toBe("ada@example.com");
    expect(hint).toMatch(/SameSite=Strict/i);
    expect(hint).not.toMatch(/HttpOnly/i);
  });

  it.each([
    [true, 2_592_000],
    [false, 86_400],
  ])("carries remember=%s from the first factor to a %i-second session cookie", async (remember, maxAge) => {
    replies["POST /api/v1/auth/email/verify"] = () => ({
      status: 200,
      body: { status: "2fa_required", pre_auth_token: PRE_AUTH, next: "/acme/endpoints" },
    });
    const first = await call("email/verify", { body: { email: "ada@example.com", code: "123456", remember } });
    expect(seen[0].body).toEqual({ email: "ada@example.com", code: "123456", remember });

    replies["POST /api/v1/auth/2fa/exchange"] = () => ({ status: 200, body: BUNDLE });
    const second = await call("2fa/exchange", {
      body: { code: "654321" },
      cookies: { [lib.PRE_AUTH_COOKIE_NAME]: cookieValue(first.setCookies, lib.PRE_AUTH_COOKIE_NAME) as string },
    });
    expect(second.json).toEqual({ ok: true, next: "/acme/endpoints" });
    expect(cookieLine(second.setCookies, session.SESSION_COOKIE_NAME)).toMatch(new RegExp(`Max-Age=${maxAge}(;|$)`));
    const opened = await session.open(cookieValue(second.setCookies, session.SESSION_COOKIE_NAME), SECRET);
    expect(opened).toMatchObject({ remember });
  });

  it("accepts a backup code", async () => {
    replies["POST /api/v1/auth/2fa/exchange"] = () => ({ status: 200, body: BUNDLE });
    const pre = Buffer.from(JSON.stringify({ t: PRE_AUTH, r: false, n: "/" })).toString("base64url");
    const { json } = await call("2fa/exchange", {
      body: { backup_code: "abcd-efgh" },
      cookies: { [lib.PRE_AUTH_COOKIE_NAME]: pre },
    });
    expect(json).toEqual({ ok: true, next: "/" });
    expect(seen[0].body).toEqual({ pre_auth_token: PRE_AUTH, backup_code: "abcd-efgh" });
  });

  it("refuses an exchange without a pending sign-in", async () => {
    const { res, json } = await call("2fa/exchange", { body: { code: "654321" } });
    expect(res.status).toBe(401);
    expect(json).toEqual({ ok: false, code: "2fa_session_expired" });
    expect(seen).toHaveLength(0);
  });

  it("needs exactly one of code and backup_code", async () => {
    const { res } = await call("2fa/exchange", { body: { code: "1", backup_code: "2" } });
    expect(res.status).toBe(422);
  });
});

describe("2FA status, passkey and trusted browsers", () => {
  const PENDING = Buffer.from(JSON.stringify({ t: PRE_AUTH, r: true, n: "/acme" })).toString("base64url");
  const BROWSER = "tb_TRUSTED-BROWSER";
  const status = (cookies: Record<string, string> = {}) =>
    call("2fa/status", { method: "GET", headers: { "content-type": "" }, cookies });

  it("answers expired without asking identity when there is no pending sign-in", async () => {
    const { json } = await status();
    expect(json).toEqual({ ok: true, next: "/sign-in", status: "expired" });
    expect(seen).toHaveLength(0);
  });

  it("passes on an active sign-in and drops the cookie of an expired one", async () => {
    replies["POST /api/v1/auth/2fa/pending"] = () => ({
      status: 200,
      body: { status: "active", expires_in: 200, attempts_left: 4, trust_allowed: true },
    });
    const active = await status({ [lib.PRE_AUTH_COOKIE_NAME]: PENDING });
    expect(active.json).toEqual({ ok: true, next: "/acme", status: "active", attempts_left: 4, expires_in: 200, trust_allowed: true });
    expect(seen[0].body).toEqual({ pre_auth_token: PRE_AUTH });
    expectNoTokens(active.text);

    replies["POST /api/v1/auth/2fa/pending"] = () => ({ status: 200, body: { status: "expired" } });
    const expired = await status({ [lib.PRE_AUTH_COOKIE_NAME]: PENDING });
    expect(expired.json).toEqual({ ok: true, next: "/acme", status: "expired" });
    expect(cookieLine(expired.setCookies, lib.PRE_AUTH_COOKIE_NAME)).toMatch(/Max-Age=0/);
  });

  it("asks to trust the browser and keeps its token in an httpOnly cookie for 30 days", async () => {
    const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
    replies["POST /api/v1/auth/2fa/exchange"] = () => ({
      status: 200,
      body: { ...BUNDLE, trusted_browser_token: BROWSER, trusted_browser_expires_at: expires },
    });
    const { json, text, setCookies } = await call("2fa/exchange", {
      body: { code: "654321", trust_browser: true },
      cookies: { [lib.PRE_AUTH_COOKIE_NAME]: PENDING },
    });
    expect(json).toEqual({ ok: true, next: "/acme" });
    expect(text).not.toContain(BROWSER);
    expect(seen[0].body).toEqual({ pre_auth_token: PRE_AUTH, code: "654321", trust_browser: true });
    const line = cookieLine(setCookies, lib.TRUSTED_BROWSER_COOKIE_NAME);
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/Path=\/api\/auth\/2fa/);
    expect(Number(/Max-Age=(\d+)/.exec(line)?.[1])).toBeGreaterThan(29 * 86_400);
  });

  it("passes on how many backup codes are left", async () => {
    replies["POST /api/v1/auth/2fa/exchange"] = () => ({ status: 200, body: { ...BUNDLE, backup_codes_remaining: 2 } });
    const { json } = await call("2fa/exchange", { body: { backup_code: "abcd-efgh" }, cookies: { [lib.PRE_AUTH_COOKIE_NAME]: PENDING } });
    expect(json).toEqual({ ok: true, next: "/acme", backup_codes_remaining: 2 });
  });

  it("signs a trusted browser straight in", async () => {
    replies["POST /api/v1/auth/2fa/pending"] = () => ({ status: 200, body: { status: "active", expires_in: 200, attempts_left: 5, trust_allowed: true } });
    replies["POST /api/v1/auth/2fa/trusted"] = () => ({ status: 200, body: BUNDLE });
    const { json, text, setCookies } = await status({ [lib.PRE_AUTH_COOKIE_NAME]: PENDING, [lib.TRUSTED_BROWSER_COOKIE_NAME]: BROWSER });
    expect(json).toEqual({ ok: true, next: "/acme", status: "signed_in" });
    expectNoTokens(text);
    expect(seen[1].body).toEqual({ pre_auth_token: PRE_AUTH, trusted_browser_token: BROWSER });
    const opened = await session.open(cookieValue(setCookies, session.SESSION_COOKIE_NAME), SECRET);
    expect(opened).toMatchObject({ access: ACCESS, remember: true });
    expect(cookieLine(setCookies, lib.PRE_AUTH_COOKIE_NAME)).toMatch(/Max-Age=0/);
  });

  it("forgets a trust identity no longer honours, and never uses one against policy", async () => {
    replies["POST /api/v1/auth/2fa/pending"] = () => ({ status: 200, body: { status: "active", expires_in: 200, attempts_left: 5, trust_allowed: true } });
    replies["POST /api/v1/auth/2fa/trusted"] = () => ({ status: 400, body: { status: 400, title: "Invalid code", code: "invalid_code" } });
    const cleared = await status({ [lib.PRE_AUTH_COOKIE_NAME]: PENDING, [lib.TRUSTED_BROWSER_COOKIE_NAME]: BROWSER });
    expect(cleared.json).toMatchObject({ ok: true, status: "active" });
    expect(cookieLine(cleared.setCookies, lib.TRUSTED_BROWSER_COOKIE_NAME)).toMatch(/Max-Age=0/);

    seen = [];
    replies["POST /api/v1/auth/2fa/pending"] = () => ({ status: 200, body: { status: "active", expires_in: 200, attempts_left: 5 } });
    const policy = await status({ [lib.PRE_AUTH_COOKIE_NAME]: PENDING, [lib.TRUSTED_BROWSER_COOKIE_NAME]: BROWSER });
    expect(policy.json).toMatchObject({ status: "active", trust_allowed: false });
    expect(seen.map((s) => s.path)).toEqual(["/api/v1/auth/2fa/pending"]);
  });

  it("finishes the pending sign-in with a passkey and drops it", async () => {
    replies["POST /api/v1/auth/passkeys/login/verify"] = () => ({ status: 200, body: BUNDLE });
    const { json, setCookies } = await call("2fa/passkey", {
      body: { challenge_id: "ch_1", credential: { id: "x" } },
      cookies: { [lib.PRE_AUTH_COOKIE_NAME]: PENDING },
    });
    expect(json).toEqual({ ok: true, next: "/acme", email: "ada@example.com" });
    expect(seen[0].body).toEqual({ challenge_id: "ch_1", response: { id: "x" }, remember: true, pre_auth_token: PRE_AUTH });
    expect(cookieLine(setCookies, lib.PRE_AUTH_COOKIE_NAME)).toMatch(/Max-Age=0/);
  });
});

describe("POST /api/auth/handoff", () => {
  it("redeems the OAuth handoff code", async () => {
    replies["POST /api/v1/auth/handoff"] = () => ({ status: 200, body: BUNDLE });
    const { json, text, setCookies } = await call("handoff", { body: { code: "hof_1", next: "/acme/requests" } });
    expect(json).toEqual({ ok: true, next: "/acme/requests" });
    expectNoTokens(text);
    expect(seen[0].body).toEqual({ code: "hof_1", binding: "" });
    expect(cookieValue(setCookies, session.SESSION_COOKIE_NAME)).toBeTruthy();
  });
});

describe("passkeys", () => {
  it("returns the WebAuthn options", async () => {
    const options = { publicKey: { challenge: "Y2hhbA", rpId: "apilens.test" } };
    replies["POST /api/v1/auth/passkeys/login/options"] = () => ({
      status: 200,
      body: { challenge_id: "ch_1", options },
    });
    const { json } = await call("passkeys/login/options", { body: {} });
    expect(json).toEqual({ ok: true, next: "/sign-in", challenge_id: "ch_1", options });
    expect(seen[0].body).toEqual({});
  });

  it("verifies the assertion and sets the session", async () => {
    replies["POST /api/v1/auth/passkeys/login/verify"] = () => ({ status: 200, body: BUNDLE });
    const credential = { id: "cred", response: { signature: "c2ln" }, type: "public-key" };
    const { json, text, setCookies } = await call("passkeys/login/verify", {
      body: { challenge_id: "ch_1", credential, remember: true },
    });
    expect(json).toEqual({ ok: true, next: "/", email: "ada@example.com" });
    expectNoTokens(text);
    expect(seen[0].body).toEqual({ challenge_id: "ch_1", response: credential, remember: true });
    expect(await session.open(cookieValue(setCookies, session.SESSION_COOKIE_NAME), SECRET)).toMatchObject({
      uid: "usr_1",
    });
  });

  it("K6: parks another account's passkey sign-in in a cookie until confirmed", async () => {
    replies["POST /api/v1/auth/passkeys/login/verify"] = () => ({
      status: 409,
      body: { status: 409, title: "Passkey for another account", code: "passkey_account_mismatch", email: "amit@gmail.com", pending_token: PENDING_PASSKEY },
    });
    const credential = { id: "cred", type: "public-key" };
    const first = await call("passkeys/login/verify", {
      body: { challenge_id: "ch_1", credential, remember: true, next: "/acme", email: "neel@acme.dev" },
    });
    expect(first.res.status).toBe(409);
    expect(first.json).toEqual({ ok: false, code: "passkey_account_mismatch", email: "amit@gmail.com" });
    expectNoTokens(first.text);
    expect(seen[0].body).toEqual({ challenge_id: "ch_1", response: credential, remember: true, email: "neel@acme.dev" });
    expect(cookieValue(first.setCookies, session.SESSION_COOKIE_NAME)).toBeUndefined();
    const line = cookieLine(first.setCookies, lib.PASSKEY_CONFIRM_COOKIE_NAME);
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/Path=\/api\/auth\/passkeys\/login/);

    seen = [];
    replies["POST /api/v1/auth/passkeys/login/confirm"] = () => ({ status: 200, body: { ...BUNDLE, user: { ...USER, email: "amit@gmail.com" } } });
    const second = await call("passkeys/login/confirm", {
      body: {},
      cookies: { [lib.PASSKEY_CONFIRM_COOKIE_NAME]: cookieValue(first.setCookies, lib.PASSKEY_CONFIRM_COOKIE_NAME) as string },
    });
    expect(second.json).toEqual({ ok: true, next: "/acme", email: "amit@gmail.com" });
    expectNoTokens(second.text);
    expect(seen[0].body).toEqual({ pending_token: PENDING_PASSKEY });
    expect(cookieValue(second.setCookies, session.SESSION_COOKIE_NAME)).toBeTruthy();
    expect(cookieLine(second.setCookies, lib.PASSKEY_CONFIRM_COOKIE_NAME)).toMatch(/Max-Age=0/);
  });

  it("K7: an SSO-enforced account gets where SSO starts, for that account", async () => {
    replies["POST /api/v1/auth/passkeys/login/verify"] = () => ({
      status: 403,
      body: { status: 403, code: "sso_required", start_url: "https://id.example.com/api/v1/auth/sso/acme/start", email: "neel@acme.dev" },
    });
    const { res, json, setCookies } = await call("passkeys/login/verify", { body: { challenge_id: "ch_1", credential: { id: "x" }, next: "/acme" } });
    expect(res.status).toBe(403);
    expect(json).toMatchObject({ ok: false, code: "sso_required", email: "neel@acme.dev" });
    expect(json.start_url).toMatch(/^\/auth\/start\?to=/);
    const start = new URL(unwrapSignInStart(json.start_url as string));
    expect(start.pathname).toBe("/api/v1/auth/sso/acme/start");
    expect(start.searchParams.get("login_hint")).toBe("neel@acme.dev");
    expect(start.searchParams.get("next")).toBe("/acme");
    expect(cookieValue(setCookies, session.SESSION_COOKIE_NAME)).toBeUndefined();
  });

  it("K6: confirming without a parked sign-in starts over", async () => {
    const { res, json } = await call("passkeys/login/confirm", { body: {} });
    expect(res.status).toBe(401);
    expect(json).toEqual({ ok: false, code: "invalid_token" });
    expect(seen).toHaveLength(0);
  });

  it("rejects a missing credential", async () => {
    const { res } = await call("passkeys/login/verify", { body: { challenge_id: "ch_1" } });
    expect(res.status).toBe(422);
    expect(seen).toHaveLength(0);
  });
});

describe("POST /api/auth/logout", () => {
  it("revokes the refresh token at identity and clears the cookie", async () => {
    replies["POST /api/v1/auth/logout"] = () => ({ status: 204 });
    const cookie = await session.seal(
      { access: ACCESS, refresh: REFRESH, exp: 2_000_000_000, remember: true, uid: "usr_1" },
      SECRET,
    );
    const { res, json, text, setCookies } = await call("logout", {
      cookies: { [session.SESSION_COOKIE_NAME]: cookie },
      headers: { "content-type": "" },
    });
    expect(res.status).toBe(200);
    expect(json).toEqual({ ok: true, next: "/sign-in?reason=signed_out" });
    expectNoTokens(text);
    expect(seen[0].body).toEqual({ refresh_token: REFRESH });
    expect(seen[0].headers.authorization).toBe(`Bearer ${ACCESS}`);
    expect(seen[0].headers["x-forwarded-for"]).toBe("203.0.113.7, 10.0.0.1");
    expect(cookieLine(setCookies, session.SESSION_COOKIE_NAME)).toMatch(/Max-Age=0/);
  });

  it("still clears the cookie when identity fails", async () => {
    replies["POST /api/v1/auth/logout"] = () => ({ status: 503, body: { status: 503, title: "Unavailable" } });
    const cookie = await session.seal(
      { access: ACCESS, refresh: REFRESH, exp: 2_000_000_000, remember: false, uid: "usr_1" },
      SECRET,
    );
    const { json, setCookies } = await call("logout", { cookies: { [session.SESSION_COOKIE_NAME]: cookie } });
    expect(json).toEqual({ ok: true, next: "/sign-in?reason=signed_out" });
    expect(cookieLine(setCookies, session.SESSION_COOKIE_NAME)).toMatch(/Max-Age=0/);
  });

  it("does not call identity without a valid session", async () => {
    const { json } = await call("logout", { cookies: { [session.SESSION_COOKIE_NAME]: "tampered" } });
    expect(json).toEqual({ ok: true, next: "/sign-in?reason=signed_out" });
    expect(seen).toHaveLength(0);
  });

  it("rejects a cross-origin logout", async () => {
    const { res } = await call("logout", { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });
});

describe("fromError", () => {
  it("passes identity's attempts_left through", async () => {
    const { ApiError } = await import("./identity");
    const err = new ApiError({ status: 400, code: "invalid_code", message: "wrong", problem: { code: "invalid_code", attempts_left: 2 } });
    const res = lib.fromError(err);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, code: "invalid_code", attempts_left: 2 });
  });
});

describe("transport failures", () => {
  it("maps an unreachable identity to 502 with the client's code", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { createClient } = await import("./identity");
    const thrown = await createClient({ baseUrl: `http://127.0.0.1:${port}` })
      .emailStart({ email: "ada@example.com", intent: "signin" })
      .catch((err: unknown) => err);
    const res = lib.fromError(thrown);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, code: "network_error" });
  });
});
