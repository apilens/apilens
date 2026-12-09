import { describe, expect, it } from "vitest";
import { EXPIRED_MESSAGE, LOCKED_MESSAGE, USED_MESSAGE } from "./email-verify";
import { clearsOnTyping, verifyView } from "./verify-view";

describe("verifyView", () => {
  it("starts with Verify and the resend row", () => {
    expect(verifyView(null)).toEqual({
      message: null,
      primary: "verify",
      invalid: false,
      locked: false,
      clear: false,
      resendRow: true,
      enabled: true,
    });
  });

  it("counts identity's attempts left on a wrong code and warns on the last (87:1065, V4)", () => {
    const v = verifyView({ kind: "invalid_code", left: 3 });
    expect(v).toMatchObject({ message: "Wrong code. 3 attempts left.", primary: "verify", invalid: true, clear: true, enabled: false });
    expect(verifyView({ kind: "invalid_code", left: 1 }).message).toBe("Wrong code. 1 attempt left. One more wrong code locks this one.");
    expect(verifyView({ kind: "invalid_code", left: null }).message).toBe("Wrong code.");
  });

  it("locks the boxes and offers a new code (V5)", () => {
    expect(verifyView({ kind: "too_many_attempts" })).toMatchObject({
      message: LOCKED_MESSAGE,
      primary: "new_code",
      locked: true,
      clear: true,
      resendRow: false,
      enabled: true,
    });
  });

  it("keeps an expired code red and offers a new one (V6)", () => {
    expect(verifyView({ kind: "code_expired" })).toMatchObject({
      message: EXPIRED_MESSAGE,
      primary: "new_code",
      invalid: true,
      clear: false,
      resendRow: false,
    });
  });

  it("reads an older code after a resend as wrong, pointing at the newest email (V7)", () => {
    expect(verifyView({ kind: "code_used", resent: true, left: 5 })).toMatchObject({
      message: "Wrong code. 5 attempts left. Use the code from the newest email.",
      primary: "verify",
      clear: true,
      resendRow: true,
    });
  });

  it("says a code used elsewhere needs a new one (V14)", () => {
    expect(verifyView({ kind: "code_used", resent: false, left: null })).toMatchObject({
      message: USED_MESSAGE,
      primary: "new_code",
      invalid: true,
      clear: false,
      resendRow: false,
      enabled: true,
    });
  });
});

describe("verifyView when the check itself failed", () => {
  it("keeps the digits and offers Try again when offline (V17)", () => {
    expect(verifyView({ kind: "network" })).toMatchObject({
      message: "We couldn’t reach APILens. Check your connection and try again.",
      primary: "retry",
      invalid: false,
      clear: false,
      enabled: true,
    });
  });

  it("keeps the digits and Verify on a server error (V18)", () => {
    expect(verifyView({ kind: "error", code: "http_500" })).toMatchObject({
      message: "Something went wrong checking your code. Try again.",
      primary: "verify",
      invalid: false,
      clear: false,
      enabled: true,
    });
  });

  it("counts a rate limit down with Verify off until it ends (V19)", () => {
    expect(verifyView({ kind: "rate_limited" }, 24)).toMatchObject({
      message: "Too many attempts. Try again in 24 seconds.",
      primary: "verify",
      clear: false,
      enabled: false,
    });
    expect(verifyView({ kind: "rate_limited" }, 0).enabled).toBe(true);
  });
});

describe("clearsOnTyping", () => {
  it("clears errors about the last code but not a dead code", () => {
    expect(clearsOnTyping({ kind: "invalid_code", left: 2 })).toBe(true);
    expect(clearsOnTyping({ kind: "code_used", resent: true, left: 5 })).toBe(true);
    expect(clearsOnTyping({ kind: "code_used", resent: false, left: null })).toBe(false);
    expect(clearsOnTyping({ kind: "code_expired" })).toBe(false);
    expect(clearsOnTyping({ kind: "too_many_attempts" })).toBe(false);
  });
});
