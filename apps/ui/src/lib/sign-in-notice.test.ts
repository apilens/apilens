import { describe, expect, it } from "vitest";
import { GENERIC_SIGN_IN_NOTICE, SIGN_IN_NOTICES, signInNotice, withoutNoticeParams } from "./sign-in-notice";

describe("signInNotice", () => {
  it("has copy for every documented code", () => {
    expect(Object.keys(SIGN_IN_NOTICES).sort()).toEqual(
      [
        "2fa_expired",
        "2fa_locked",
        "account_deleted",
        "account_deleting",
        "browser_mismatch",
        "oauth_denied",
        "oauth_email_unverified",
        "session_expired",
        "signed_out",
        "sso_required",
        "sso_account_not_linked",
      ].sort(),
    );
  });

  it("keeps each notice short, plain and ending in a full stop", () => {
    for (const { text } of [...Object.values(SIGN_IN_NOTICES), GENERIC_SIGN_IN_NOTICE]) {
      expect(text).toMatch(/\.$/);
      expect(text.length).toBeLessThanOrEqual(120);
      expect(text).not.toMatch(/!|error code|oops/i);
    }
  });

  it("matches the design's copy and tone (D1, D3, D5, F1, F6)", () => {
    expect(signInNotice({ error: "oauth_denied" })).toEqual({
      code: "oauth_denied",
      tone: "info",
      text: "Google sign-in was cancelled. Try again, or use another way to sign in.",
    });
    expect(signInNotice({ error: "oauth_email_unverified" })).toEqual({
      code: "oauth_email_unverified",
      tone: "error",
      text: "That provider account has no verified email. Verify it with the provider, or sign in with an email code.",
    });
    expect(signInNotice({ error: "sso_required" })).toEqual({
      code: "sso_required",
      tone: "info",
      text: "Your organization requires single sign-on. Sign in through your company’s identity provider.",
    });
    expect(signInNotice({ reason: "signed_out" })).toEqual({ code: "signed_out", tone: "info", text: "You’re signed out. Sign in again whenever you’re ready." });
    expect(signInNotice({ error: "account_deleting" })).toEqual({
      code: "account_deleting",
      tone: "warn",
      text: "This account is scheduled for deletion, so it can’t sign in. Contact support to restore it.",
    });
  });

  it("has no copy for oauth_identity_taken, which identity never sends (no account linking)", () => {
    expect(signInNotice({ error: "oauth_identity_taken" })).toEqual({ code: "unknown", ...GENERIC_SIGN_IN_NOTICE });
  });

  it("returns nothing without a query", () => {
    expect(signInNotice({})).toBeNull();
    expect(signInNotice({ error: "", reason: "" })).toBeNull();
  });

  it("maps known reasons and errors", () => {
    expect(signInNotice({ reason: "session_expired" })).toMatchObject({ code: "session_expired", tone: "warn" });
    expect(signInNotice({ reason: "signed_out" })).toMatchObject({ code: "signed_out", tone: "info" });
    expect(signInNotice({ reason: "2fa_locked" })).toMatchObject({ code: "2fa_locked", tone: "warn" });
    expect(signInNotice({ reason: "2fa_expired" })).toMatchObject({ code: "2fa_expired", tone: "warn" });
    expect(signInNotice({ error: "account_deleting" })).toMatchObject({ code: "account_deleting", tone: "warn" });
    expect(signInNotice({ error: "sso_required" })?.text).toBe(SIGN_IN_NOTICES.sso_required.text);
  });

  it("shows the generic line for an unknown or malformed error, never the raw value", () => {
    for (const error of ["oauth_state_mismatch_x", "<script>alert(1)</script>", "Your account was hacked", "constructor", "x".repeat(200)]) {
      const n = signInNotice({ error });
      expect(n).toEqual({ code: "unknown", ...GENERIC_SIGN_IN_NOTICE });
      expect(n?.text).not.toContain(error);
    }
    expect(GENERIC_SIGN_IN_NOTICE.text).toBe("Sign-in didn’t complete. Try again.");
  });

  it("ignores an unknown reason", () => {
    expect(signInNotice({ reason: "nope" })).toBeNull();
    expect(signInNotice({ reason: "toString" })).toBeNull();
  });

  it("prefers error over reason and takes the first of repeated params", () => {
    expect(signInNotice({ error: "oauth_email_unverified", reason: "signed_out" })?.code).toBe("oauth_email_unverified");
    expect(signInNotice({ reason: ["session_expired", "signed_out"] })?.code).toBe("session_expired");
  });
});

describe("withoutNoticeParams", () => {
  it("drops error and reason, keeps everything else", () => {
    expect(withoutNoticeParams("https://app.example.com/sign-in?reason=signed_out")).toBe("/sign-in");
    expect(withoutNoticeParams("https://app.example.com/sign-in?error=x&next=%2Fprojects&reason=y#h")).toBe(
      "/sign-in?next=%2Fprojects#h",
    );
  });
});
