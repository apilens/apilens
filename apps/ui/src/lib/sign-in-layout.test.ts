import { describe, expect, it } from "vitest";
import { signInLayout } from "./sign-in-layout";

describe("signInLayout", () => {
  it("puts Continue first and Google below it when Google is configured (78:557)", () => {
    expect(signInLayout({ google: true, sso: null })).toEqual({ primary: "Continue", google: true, quiet: "create_account" });
  });

  it("drops or and Google when Google is not configured (D6)", () => {
    expect(signInLayout({ google: false, sso: null })).toMatchObject({ primary: "Continue", google: false });
  });

  it("goes to SSO when the domain has it, offering the code when SSO is optional", () => {
    expect(signInLayout({ google: true, sso: { enforced: false } })).toMatchObject({ primary: "Continue with SSO", quiet: "email_code" });
    expect(signInLayout({ google: true, sso: { enforced: true } })).toMatchObject({ primary: "Continue with SSO", quiet: "create_account" });
  });
});
