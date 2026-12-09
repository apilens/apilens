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

  it("goes to SSO when the domain has it, offering the code when SSO is optional", () => {
    expect(signInLayout({ google: true, passkeyAutofill: false, sso: { enforced: false } })).toMatchObject({ primary: "Continue with SSO", quiet: "email_code" });
    expect(signInLayout({ google: true, passkeyAutofill: false, sso: { enforced: true } })).toMatchObject({ primary: "Continue with SSO", quiet: "create_account" });
  });
});
