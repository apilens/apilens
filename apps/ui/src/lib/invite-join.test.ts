import { describe, expect, it, vi } from "vitest";
import { joinInvite, verifyInviteCode } from "./invite-join";

const answer = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
const names = { first: " Neel ", last: "" };

describe("joinInvite", () => {
  it("sends the trimmed names, never an address", async () => {
    const f = answer(200, { ok: true, next: "/project/shop" });
    expect(await joinInvite("t/1", names, f)).toEqual({ kind: "joined", next: "/project/shop" });
    expect(f.mock.calls[0][0]).toBe("/api/auth/invitations/t%2F1/join");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ first_name: "Neel" });
  });

  it("asks for the code when one was sent, also moments ago", async () => {
    expect(await joinInvite("t", names, answer(200, { ok: true, next: "/invite/t", code_sent: true, retry_after: 30 }))).toEqual({ kind: "code_sent", retryAfter: 30 });
    expect(await joinInvite("t", names, answer(429, { ok: false, code: "resend_cooldown", retry_after: 12 }))).toEqual({ kind: "code_sent", retryAfter: 12 });
  });

  it("tells a stale page, a limit and a failure apart", async () => {
    for (const code of ["invite_revoked", "invite_expired", "invalid_token", "sso_required", "account_exists"]) {
      expect(await joinInvite("t", names, answer(410, { ok: false, code }))).toEqual({ kind: "stale" });
    }
    expect(await joinInvite("t", names, answer(429, { ok: false, code: "rate_limited", retry_after: 60 }))).toEqual({ kind: "rate_limited", retryAfter: 60 });
    expect(await joinInvite("t", names, answer(500, { ok: false, code: "server_error" }))).toEqual({ kind: "error" });
    expect(await joinInvite("t", names, vi.fn<typeof fetch>(async () => Promise.reject(new Error("offline"))))).toEqual({ kind: "error" });
  });
});

it("verifyInviteCode posts the code alone and sends a second factor back to the invitation", async () => {
  const f = answer(401, { ok: false, code: "2fa_required", next: "/invite/t" });
  expect(await verifyInviteCode("t", "123456", true, f)).toEqual({ kind: "2fa_required", next: "/auth/2fa?next=%2Finvite%2Ft" });
  expect(f.mock.calls[0][0]).toBe("/api/auth/invitations/t/verify");
  expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ code: "123456", remember: true });
});
