import { describe, expect, it } from "vitest";
import { showsOr, signInLayout } from "./sign-in-layout";

describe("signInLayout", () => {
  it("puts Continue first, then the passkey button and Google below or (78:557)", () => {
    expect(signInLayout({ google: true, passkeys: true, sso: null })).toEqual({ primary: "Continue", passkey: true, google: true, quiet: "create_account" });
  });

  it("drops Google when Google is not configured (D6), keeping or for the passkey button", () => {
    const layout = signInLayout({ google: false, passkeys: true, sso: null });
    expect(layout).toMatchObject({ primary: "Continue", passkey: true, google: false });
    expect(showsOr(layout)).toBe(true);
  });

  it("hides the passkey button without WebAuthn (C7), and or with nothing below it", () => {
    expect(signInLayout({ google: true, passkeys: false, sso: null }).passkey).toBe(false);
    expect(showsOr(signInLayout({ google: false, passkeys: false, sso: null }))).toBe(false);
  });

  it("switches to the SSO layout when the domain has SSO (76:86): no Google, no passkey button, the code as the quiet action", () => {
    expect(signInLayout({ google: true, passkeys: true, sso: { enforced: false } })).toEqual({
      primary: "Continue with SSO",
      passkey: false,
      google: false,
      quiet: "email_code",
    });
  });

  it("offers no code when the domain enforces SSO (B1)", () => {
    expect(signInLayout({ google: true, passkeys: true, sso: { enforced: true } })).toEqual({
      primary: "Continue with SSO",
      passkey: false,
      google: false,
      quiet: "create_account",
    });
  });

  it("names sign up's primary Create account and offers sign in (87:1008), without a passkey button", () => {
    expect(signInLayout({ mode: "signup", google: true, passkeys: true, sso: null })).toEqual({
      primary: "Create account",
      passkey: false,
      google: true,
      quiet: "sign_in",
    });
    expect(signInLayout({ mode: "signup", google: false, passkeys: false, sso: { enforced: true } }).quiet).toBe("sign_in");
  });
});
