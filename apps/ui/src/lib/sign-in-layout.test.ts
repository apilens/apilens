import { describe, expect, it } from "vitest";
import { signInLayout } from "./sign-in-layout";

describe("signInLayout", () => {
  it("puts Continue first and Google below it when Google is configured (78:557)", () => {
    expect(signInLayout({ google: true, passkeyAutofill: true, sso: null })).toEqual({ primary: "Continue", passkeyBadge: true, google: true, quiet: "create_account" });
  });

  it("drops or and Google when Google is not configured (D6)", () => {
    expect(signInLayout({ google: false, passkeyAutofill: true, sso: null })).toMatchObject({ primary: "Continue", google: false });
  });

  it("shows the passkey badge only when autofill can offer a passkey (C1, C7)", () => {
    expect(signInLayout({ google: true, passkeyAutofill: true, sso: null }).passkeyBadge).toBe(true);
    expect(signInLayout({ google: true, passkeyAutofill: false, sso: null }).passkeyBadge).toBe(false);
  });

  it("switches to the SSO layout when the domain has SSO (76:86): no Google, no badge, the code as the quiet action", () => {
    expect(signInLayout({ google: true, passkeyAutofill: true, sso: { enforced: false } })).toEqual({
      primary: "Continue with SSO",
      passkeyBadge: false,
      google: false,
      quiet: "email_code",
    });
  });

  it("offers no code when the domain enforces SSO (B1)", () => {
    expect(signInLayout({ google: true, passkeyAutofill: true, sso: { enforced: true } })).toEqual({
      primary: "Continue with SSO",
      passkeyBadge: false,
      google: false,
      quiet: "create_account",
    });
  });

  it("names sign up's primary Create account and offers sign in (87:1008), without a passkey badge", () => {
    expect(signInLayout({ mode: "signup", google: true, passkeyAutofill: true, sso: null })).toEqual({
      primary: "Create account",
      passkeyBadge: false,
      google: true,
      quiet: "sign_in",
    });
    expect(signInLayout({ mode: "signup", google: false, passkeyAutofill: false, sso: { enforced: true } }).quiet).toBe("sign_in");
  });
});
