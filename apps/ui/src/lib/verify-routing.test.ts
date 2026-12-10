// The Verify routing table (Figma 115:11040), one case per row that the browser side decides.
// Rows decided by identity (sessions, attempts, resend limits) are covered by its Go tests; rows
// decided by the magic-link exchange by `magic-link.test.ts`.
import { describe, expect, it, vi } from "vitest";
import { decide } from "./auth-gate";
import { completesCode, normaliseCode } from "./code-input";
import { resendIntent, startEmail } from "./email-start";
import { LOCKED_MESSAGE, USED_MESSAGE, verifyEmailCode } from "./email-verify";
import { namePath } from "./onboarding-invite";
import { REMEMBERED_ACCOUNT_KEY } from "./remembered-account";
import { rememberCookie, rememberFromCookie } from "./remember-choice";
import { CODE_TTL_MS, codeStale, signedInElsewhere } from "./verify-tabs";
import { verifyView, verifyWays } from "./verify-view";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const answer = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => json(status, body));
const input = { email: "neel@acme.dev", code: "482913", remember: true };
const session = { access: "a", refresh: "r", exp: 4_000_000_000, remember: true, uid: "usr_1" };
const gate = (pathname: string, search: string, signedIn: boolean) =>
  decide({ pathname, search, session: signedIn ? session : null, nowSeconds: 1_000, dev: false });

describe("Verify routing table (115:11040)", () => {
  it("code typed, or pasted with spaces or dashes: non-digits dropped, six digits submit", () => {
    expect(normaliseCode("482 913")).toBe("482913");
    expect(normaliseCode("482-913")).toBe("482913");
    expect(completesCode("48291", "482913")).toBe(true);
  });

  it("right code, returning user: lands on next", async () => {
    expect(await verifyEmailCode(input, answer(200, { ok: true, next: "/project/checkout/traffic" }))).toEqual({
      kind: "signed_in",
      next: "/project/checkout/traffic",
    });
  });

  it("right code, 2FA on: the authenticator step carrying next", async () => {
    expect(await verifyEmailCode({ ...input, next: "/acme" }, answer(200, { ok: false, code: "2fa_required", next: "/acme" }))).toEqual({
      kind: "2fa_required",
      next: "/auth/2fa?next=%2Facme",
    });
  });

  it("right code, new address with no name: the name step first, then next", () => {
    expect(namePath("/onboarding/welcome")).toBe("/onboarding/name?next=%2Fonboarding%2Fwelcome");
  });

  it("wrong code with 2–4 attempts left, and the last one", () => {
    expect(verifyView({ kind: "invalid_code", left: 3 }).message).toBe("Wrong code. 3 attempts left.");
    expect(verifyView({ kind: "invalid_code", left: 1 }).message).toBe("Wrong code. 1 attempt left. One more wrong code locks this one.");
  });

  it("5th wrong code: locked until a new one", () => {
    expect(verifyView({ kind: "too_many_attempts" })).toMatchObject({ message: LOCKED_MESSAGE, primary: "new_code", locked: true });
  });

  it("right code after 15 minutes: expired, a new code", () => {
    expect(verifyView({ kind: "code_expired" }).primary).toBe("new_code");
  });

  it("old code after a resend points at the newest email; a used code needs a new one", () => {
    expect(verifyView({ kind: "code_used", resent: true, left: 5 }).message).toMatch(/Use the code from the newest email\.$/);
    expect(verifyView({ kind: "code_used", resent: false, left: null }).message).toBe(USED_MESSAGE);
  });

  it("resend inside 30 s: a resend waits, a first send goes on to verify", async () => {
    const cooldown = answer(429, { ok: false, code: "resend_cooldown", retry_after: 18 });
    expect(await startEmail({ email: input.email, intent: "signin", resend: true }, cooldown)).toEqual({ kind: "cooldown", retryAfter: 18 });
    expect((await startEmail({ email: input.email, intent: "signin" }, cooldown)).kind).toBe("sent");
    expect(resendIntent(null)).toBe("signin");
  });

  it("resend limit: counted down", async () => {
    expect(await startEmail({ email: input.email, intent: "signin", resend: true }, answer(429, { ok: false, code: "rate_limited", retry_after: 860 }))).toEqual({
      kind: "rate_limited",
      retryAfter: 860,
    });
  });

  it("didn't get the email: a new code, another address, a passkey", () => {
    expect(verifyWays("help", { email: input.email, resendIn: 0, passkeys: true }).map((w) => w.key)).toEqual(["new_code", "email", "passkey"]);
  });

  it("keep me signed in on / off: 30 days, or 24 hours for the code and the link", () => {
    expect(rememberFromCookie(undefined)).toBe(true);
    expect(rememberFromCookie(rememberCookie(false, false).split(";")[0].split("=")[1])).toBe(false);
  });

  it("verify: network / server / rate limit keep the code", () => {
    expect(verifyView({ kind: "network" })).toMatchObject({ primary: "retry", clear: false });
    expect(verifyView({ kind: "error", code: "http_500" })).toMatchObject({ primary: "verify", clear: false, enabled: true });
    expect(verifyView({ kind: "rate_limited" }, 24)).toMatchObject({ clear: false, enabled: false });
  });

  it("tab left open for hours: expired, said up front", () => {
    const loaded = 0;
    expect(codeStale(loaded, loaded + 3 * 60 * 60 * 1000)).toBe(true);
    expect(codeStale(loaded, loaded + CODE_TTL_MS - 1)).toBe(false);
    expect(verifyView({ kind: "stale" }).primary).toBe("new_code");
  });

  it("two tabs, signed in in one: the other notices; a refresh of it goes on to next", () => {
    expect(signedInElsewhere(REMEMBERED_ACCOUNT_KEY, JSON.stringify({ email: input.email, at: 1 }), input.email)).toBe(true);
    expect(gate("/verify", "?email=neel%40acme.dev&next=%2Facme", true)).toEqual({ action: "redirect", location: "/acme" });
  });

  it("/verify with no email: to sign in, next kept", () => {
    expect(gate("/verify", "?next=%2Facme", false)).toEqual({ action: "redirect", location: "/sign-in?next=%2Facme" });
  });

  it("refresh on /verify: email, next and retry_after stay in the URL", () => {
    expect(gate("/verify", "?flow=signin&email=neel%40acme.dev&next=%2Facme&retry_after=24", false)).toEqual({ action: "next", refresh: false });
  });

  it("back or forward after signing in: the gate sends /verify on to next", () => {
    expect(gate("/verify", "?email=neel%40acme.dev", true)).toEqual({ action: "redirect", location: "/" });
  });

  it("a magic link while signed in is the page's to decide (keep or switch)", () => {
    expect(gate("/verify", "?token=abc&email=neel%40acme.dev", true).action).toBe("next");
  });
});
