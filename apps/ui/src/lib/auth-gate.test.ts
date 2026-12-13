import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { config, proxy } from "../proxy";
import {
  REFRESH_HEADER,
  REFRESH_WINDOW_SECONDS,
  type GateRequest,
  decide,
  isPublicPath,
} from "./auth-gate";
import { SESSION_COOKIE_NAME, type SessionPayload, sealWithIv } from "./session-edge";

const NOW = 1_800_000_000;
const SESSION: SessionPayload = { access: "a", refresh: "r", exp: NOW + 900, remember: true, uid: "u1" };

function req(pathname: string, over: Partial<GateRequest> = {}): GateRequest {
  return { pathname, search: "", session: null, nowSeconds: NOW, dev: false, ...over };
}

describe("isPublicPath", () => {
  it.each(["/sign-in", "/sign-up", "/verify", "/auth", "/auth/callback", "/invite/abc", "/api/auth/login", "/unsubscribe/t0k", "/api/unsubscribe/t0k"])(
    "%s is public",
    (path) => expect(isPublicPath(path, false)).toBe(true),
  );

  it.each(["/", "/acme/incidents", "/onboarding/welcome", "/sign-in/x", "/verify/x", "/authx", "/invites", "/api/v1", "/unsubscribed"])(
    "%s needs a session",
    (path) => expect(isPublicPath(path, false)).toBe(false),
  );

  it("/design* is public in development only", () => {
    expect(isPublicPath("/design", true)).toBe(true);
    expect(isPublicPath("/design/nav", true)).toBe(true);
    expect(isPublicPath("/design", false)).toBe(false);
    expect(isPublicPath("/design/nav", false)).toBe(false);
  });
});

describe("decide: signed out", () => {
  it("/ goes to /sign-in", () => {
    expect(decide(req("/"))).toEqual({ action: "redirect", location: "/sign-in" });
  });

  it("a protected page redirects with next = path + query", () => {
    expect(decide(req("/acme/incidents", { search: "?range=24h&x=a%20b" }))).toEqual({
      action: "redirect",
      location: `/sign-in?next=${encodeURIComponent("/acme/incidents?range=24h&x=a%20b")}`,
    });
  });

  it("onboarding pages go to sign-up, then Welcome", () => {
    for (const p of ["/onboarding", "/onboarding/welcome", "/onboarding/other"]) {
      expect(decide(req(p, { search: "?x=1" }))).toEqual({
        action: "redirect",
        location: `/sign-up?next=${encodeURIComponent("/onboarding/welcome")}`,
      });
    }
    // The name step on the way to an invitation keeps where it was going (routing 105:1640).
    expect(decide(req("/onboarding/name", { search: `?next=${encodeURIComponent("/invite/t0k")}` }))).toEqual({
      action: "redirect",
      location: `/sign-up?next=${encodeURIComponent("/invite/t0k")}`,
    });
    // An outside next is dropped.
    expect(decide(req("/onboarding/name", { search: "?next=%2F%2Fevil.example" }))).toEqual({
      action: "redirect",
      location: `/sign-up?next=${encodeURIComponent("/onboarding/welcome")}`,
    });
    expect(decide(req("/onboardingx"))).toEqual({
      action: "redirect",
      location: `/sign-in?next=${encodeURIComponent("/onboardingx")}`,
    });
  });

  it("drops next when it is not a safe same-origin path", () => {
    expect(decide(req(`/${"a".repeat(600)}`))).toEqual({ action: "redirect", location: "/sign-in" });
  });

  it("/verify without an address (or a magic link) starts over at sign-in, keeping next", () => {
    expect(decide(req("/verify"))).toEqual({ action: "redirect", location: "/sign-in" });
    expect(decide(req("/verify", { search: "?next=%2Finvite%2Ft0k" }))).toEqual({
      action: "redirect",
      location: `/sign-in?next=${encodeURIComponent("/invite/t0k")}`,
    });
    expect(decide(req("/verify", { search: "?email=ada%40acme.com" }))).toEqual({ action: "next", refresh: false });
    expect(decide(req("/verify", { search: "?token=abc" }))).toEqual({ action: "next", refresh: false });
  });

  it("public pages pass without refresh", () => {
    for (const p of ["/sign-in", "/sign-up", "/auth/callback", "/invite/t0k"]) {
      expect(decide(req(p))).toEqual({ action: "next", refresh: false });
    }
  });

  it("/design is gated in production but open in development", () => {
    expect(decide(req("/design")).action).toBe("redirect");
    expect(decide(req("/design", { dev: true }))).toEqual({ action: "next", refresh: false });
  });

  it("API routes other than /api/auth get 401", () => {
    expect(decide(req("/api/v1/projects"))).toEqual({ action: "unauthorized" });
    expect(decide(req("/api/auth/login"))).toEqual({ action: "next", refresh: false });
  });
});

describe("decide: signed in", () => {
  const signedIn = (pathname: string, over: Partial<GateRequest> = {}) => req(pathname, { session: SESSION, ...over });

  it("/ passes through to the page, which routes by the user's context", () => {
    expect(decide(signedIn("/"))).toEqual({ action: "next", refresh: false });
  });

  it("/sign-in and /sign-up bounce to next or /", () => {
    expect(decide(signedIn("/sign-in"))).toEqual({ action: "redirect", location: "/" });
    expect(decide(signedIn("/sign-up", { search: "?next=%2Facme%2Fexplore%3Fq%3D1" }))).toEqual({
      action: "redirect",
      location: "/acme/explore?q=1",
    });
  });

  it("a finished sign-in step bounces on refresh or Back: /verify, /auth/2fa, /auth/recovery", () => {
    const code = `?${new URLSearchParams({ flow: "signup", email: "ada@acme.com", retry_after: "30" })}`;
    expect(decide(signedIn("/verify", { search: code }))).toEqual({ action: "redirect", location: "/" });
    const withNext = `?${new URLSearchParams({ email: "ada@acme.com", next: "/invite/t0k" })}`;
    expect(decide(signedIn("/verify", { search: withNext }))).toEqual({ action: "redirect", location: "/invite/t0k" });
    expect(decide(signedIn("/auth/2fa", { search: "?next=%2Facme" }))).toEqual({ action: "redirect", location: "/acme" });
    expect(decide(signedIn("/auth/recovery"))).toEqual({ action: "redirect", location: "/" });
  });

  it("the SSO entry is a sign-in step too: public signed out, and a signed-in visit goes on", () => {
    expect(decide(req("/sign-in-sso"))).toEqual({ action: "next", refresh: false });
    expect(decide(signedIn("/sign-in-sso", { search: "?next=%2Facme" }))).toEqual({ action: "redirect", location: "/acme" });
  });

  it("a Server Action posted from a finished sign-in step still runs: only navigations bounce", () => {
    // The code page saves the name typed at sign-up with a Server Action -- a POST to /verify --
    // right after the code has signed the user in. Bouncing it dropped the name unsaved, and the
    // user was asked for it a second time.
    const code = `?${new URLSearchParams({ flow: "signup", email: "ada@acme.com", retry_after: "30" })}`;
    expect(decide(signedIn("/verify", { search: code, method: "POST" }))).toEqual({ action: "next", refresh: false });
    expect(decide(signedIn("/sign-up", { method: "POST" }))).toEqual({ action: "next", refresh: false });
    // A refresh or Back is a GET (or HEAD), and still bounces.
    expect(decide(signedIn("/verify", { search: code, method: "GET" }))).toEqual({ action: "redirect", location: "/" });
    expect(decide(signedIn("/verify", { search: code, method: "HEAD" }))).toEqual({ action: "redirect", location: "/" });
  });

  it("a magic link and recovery's emailed pages still open while signed in", () => {
    expect(decide(signedIn("/verify", { search: "?token=abc&email=ada%40acme.com" }))).toEqual({ action: "next", refresh: false });
    expect(decide(signedIn("/verify", { search: "?link=expired" }))).toEqual({ action: "next", refresh: false });
    expect(decide(signedIn("/auth/recovery/status", { search: "?token=t" }))).toEqual({ action: "next", refresh: false });
    expect(decide(signedIn("/auth/recovery/cancel", { search: "?token=t" }))).toEqual({ action: "next", refresh: false });
  });

  it.each(["//evil.com", "/\\evil.com", "javascript:alert(1)", "https://evil.com"])(
    "unsafe next %j falls back to /",
    (next) => {
      const search = `?${new URLSearchParams({ next })}`;
      expect(decide(signedIn("/sign-in", { search }))).toEqual({ action: "redirect", location: "/" });
    },
  );

  it("an ?error= on /sign-in keeps the usual bounce for a signed-in user", () => {
    // Account linking is gone, so no error code sends a signed-in user anywhere but their app.
    for (const error of ["account_deleting", "oauth_denied", "sso_required"]) {
      expect(decide(signedIn("/sign-in", { search: `?${new URLSearchParams({ error })}` }))).toEqual({ action: "redirect", location: "/" });
    }
  });

  it("protected pages pass; refresh only within two minutes of expiry", () => {
    expect(decide(signedIn("/acme/incidents"))).toEqual({ action: "next", refresh: false });
    const near = { ...SESSION, exp: NOW + REFRESH_WINDOW_SECONDS };
    expect(decide(signedIn("/acme/incidents", { session: near }))).toEqual({ action: "next", refresh: true });
    const justOutside = { ...SESSION, exp: NOW + REFRESH_WINDOW_SECONDS + 1 };
    expect(decide(signedIn("/acme/incidents", { session: justOutside }))).toEqual({ action: "next", refresh: false });
    const expired = { ...SESSION, exp: NOW - 60 };
    expect(decide(signedIn("/acme/incidents", { session: expired }))).toEqual({ action: "next", refresh: true });
  });

  it("other public pages stay reachable", () => {
    expect(decide(signedIn("/verify", { search: "?token=abc" }))).toEqual({ action: "next", refresh: false });
    expect(decide(signedIn("/invite/t0k"))).toEqual({ action: "next", refresh: false });
  });
});

describe("matcher", () => {
  const re = new RegExp(`^${config.matcher[0]}$`);

  it.each(["/", "/sign-in", "/acme/incidents", "/api/auth/login", "/design/nav", "/invite/abc"])(
    "runs on %s",
    (path) => expect(re.test(path)).toBe(true),
  );

  it.each(["/_next/static/chunks/app.js", "/_next/image", "/favicon.ico", "/brand/logo.svg", "/robots.txt"])(
    "skips %s",
    (path) => expect(re.test(path)).toBe(false),
  );
});

describe("proxy", () => {
  const SECRET = "x".repeat(32);
  process.env.SESSION_SECRET = SECRET;
  process.env.APILENS_API_URL = "http://api.test";
  process.env.APILENS_PUBLIC_URL = "http://ui.test";

  const cookieFor = (payload: SessionPayload) => sealWithIv(payload, SECRET, new Uint8Array(12).fill(7));

  function request(path: string, cookies: Record<string, string> = {}, headers: Record<string, string> = {}) {
    const cookie = Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    return new NextRequest(`http://ui.test${path}`, { headers: { ...headers, ...(cookie ? { cookie } : {}) } });
  }

  const now = () => Math.floor(Date.now() / 1000);

  it("logged out at / redirects (302) to /sign-in", async () => {
    const res = await proxy(request("/"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://ui.test/sign-in");
  });

  it("a present but tampered cookie counts as signed out and is cleared", async () => {
    const res = await proxy(request("/project/acme/incidents", { [SESSION_COOKIE_NAME]: "AQ" + "A".repeat(60) }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://ui.test/sign-in?next=%2Fproject%2Facme%2Fincidents");
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`^${SESSION_COOKIE_NAME}=;`));
  });

  it("logged in at / reaches the page (no proxy redirect)", async () => {
    const value = await cookieFor({ ...SESSION, exp: now() + 900 });
    const res = await proxy(request("/", { [SESSION_COOKIE_NAME]: value }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("a signed-in Server Action POST to /verify reaches the action instead of a redirect", async () => {
    const value = await cookieFor({ ...SESSION, exp: now() + 900 });
    const res = await proxy(
      new NextRequest("http://ui.test/verify?flow=signup&email=ada%40acme.com", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${value}`, "next-action": "0123abcd" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("sets the refresh header near expiry and strips a forged one otherwise", async () => {
    const near = await cookieFor({ ...SESSION, exp: now() + 30 });
    let res = await proxy(request("/project/acme/incidents", { [SESSION_COOKIE_NAME]: near }));
    expect(res.status).toBe(200);
    expect(res.headers.get(`x-middleware-request-${REFRESH_HEADER}`)).toBe("1");

    const fresh = await cookieFor({ ...SESSION, exp: now() + 900 });
    res = await proxy(request("/project/acme/incidents", { [SESSION_COOKIE_NAME]: fresh }, { [REFRESH_HEADER]: "1" }));
    expect(res.headers.get(`x-middleware-request-${REFRESH_HEADER}`)).toBeNull();
    expect(res.headers.get("x-middleware-override-headers")?.split(",")).not.toContain(REFRESH_HEADER);
  });

  it("API routes without a session get 401", async () => {
    const res = await proxy(request("/api/v1/projects"));
    expect(res.status).toBe(401);
  });

  it("moves an old URL permanently (308), query kept, before the sign-in check", async () => {
    let res = await proxy(request("/acme/incidents?range=24h"));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("http://ui.test/project/acme/incidents?range=24h");
    res = await proxy(request("/orgs/acme/settings/members?q=ada"));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("http://ui.test/org/acme/team?q=ada");
    res = await proxy(request("/org/acme"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://ui.test/sign-in?next=%2Forg%2Facme");
  });
});
