import { describe, expect, it } from "vitest";
import { turnOffWarning, authenticatorLine, backupCodesPrintHtml, setupCodeError, backupCodesBadge, backupCodesLeft, backupCodesNotice, backupCodesText, enabledSince, groupSecret, isTotp, twoFactorSettingsError } from "./two-factor-settings";

describe("isTotp", () => {
  it("accepts exactly six digits", () => {
    expect(isTotp("012345")).toBe(true);
    for (const bad of ["", "12345", "1234567", "12a456", " 123456"]) expect(isTotp(bad)).toBe(false);
  });
});

describe("groupSecret", () => {
  it("groups the base32 secret in fours", () => {
    expect(groupSecret("jbswy3dpehpk3pxpjbswy3dpehpk3pxp")).toBe("JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP");
    expect(groupSecret("ABCDEF==")).toBe("ABCD EF");
    expect(groupSecret("")).toBe("");
  });
});

describe("backupCodesLeft", () => {
  it("counts in words", () => {
    expect(backupCodesLeft(10)).toBe("10 backup codes left");
    expect(backupCodesLeft(1)).toBe("1 backup code left");
    expect(backupCodesLeft(0)).toBe("No backup codes left");
  });
});

describe("enabledSince", () => {
  it("formats a date and ignores missing or bad ones", () => {
    expect(enabledSince("2026-11-04T10:00:00Z", "UTC", "en-GB")).toBe("since 4 Nov 2026");
    expect(enabledSince("2026-11-04T20:00:00Z", "Asia/Kolkata", "en-GB")).toBe("since 5 Nov 2026");
    expect(enabledSince(null, "UTC")).toBe("");
    expect(enabledSince("nope", "UTC")).toBe("");
  });
  it("uses one locale by default, so the server render and the browser agree", () => {
    expect(enabledSince("2026-12-10T10:00:00Z", "UTC")).toBe("since 10 Dec 2026");
  });
});

describe("backupCodesText", () => {
  it("lists every code under a header naming the account and the date", () => {
    const text = backupCodesText(["abcd-2345", "efgh-6777"], "you@example.com", new Date("2026-11-04T12:00:00Z"));
    const lines = text.split("\n");
    expect(lines[0]).toBe("APILens backup codes");
    expect(lines).toContain("Account: you@example.com");
    expect(lines).toContain("Generated: 2026-11-04");
    expect(lines.slice(-3)).toEqual(["abcd-2345", "efgh-6777", ""]);
  });

  it("leaves the account out when unknown", () => {
    expect(backupCodesText(["abcd-2345"], null)).not.toContain("Account:");
  });
});

describe("twoFactorSettingsError", () => {
  it("has a sentence for each code identity answers", () => {
    expect(twoFactorSettingsError("invalid_totp")).toMatch(/^Wrong code\./);
    expect(twoFactorSettingsError("invalid_totp", true)).toMatch(/^That backup code didn’t work\./);
    expect(twoFactorSettingsError("reauth_required")).toMatch(/Confirm it’s you/);
    expect(twoFactorSettingsError("not_enabled")).toMatch(/already off/);
    expect(twoFactorSettingsError("already_enabled")).toMatch(/already on/);
    expect(twoFactorSettingsError("network_error")).toMatch(/couldn’t reach/);
    expect(twoFactorSettingsError("whatever")).toBe("Something went wrong. Try again.");
  });

  it("never shouts", () => {
    for (const code of ["invalid_totp", "invalid_request", "reauth_required", "rate_limited", "x"]) {
      expect(twoFactorSettingsError(code)).not.toContain("!");
    }
  });
});

describe("backupCodesBadge", () => {
  it("counts out of ten, warns at three or fewer and says none left at zero", () => {
    expect(backupCodesBadge(8)).toEqual({ label: "8 of 10 left", tone: "neutral" });
    expect(backupCodesBadge(4)).toEqual({ label: "4 of 10 left", tone: "neutral" });
    expect(backupCodesBadge(3)).toEqual({ label: "3 of 10 left", tone: "warn" });
    expect(backupCodesBadge(1)).toEqual({ label: "1 of 10 left", tone: "warn" });
    expect(backupCodesBadge(0)).toEqual({ label: "None left", tone: "error" });
  });
});

describe("backupCodesNotice", () => {
  it("says nothing while there are enough", () => {
    expect(backupCodesNotice(10)).toBeNull();
    expect(backupCodesNotice(4)).toBeNull();
  });
  it("warns when low and alarms when none are left", () => {
    expect(backupCodesNotice(2)).toEqual({ tone: "warn", text: "Only 2 backup codes left. Make new ones so you can still sign in if you lose your phone." });
    expect(backupCodesNotice(1)?.text).toMatch(/^Only 1 backup code left\./);
    expect(backupCodesNotice(0)?.tone).toBe("error");
  });
});

describe("authenticatorLine", () => {
  it("explains the app when off and says since when when on", () => {
    expect(authenticatorLine(false, null, "UTC")).toMatch(/^Each sign-in asks for a 6-digit code/);
    expect(authenticatorLine(true, "2026-12-09T10:00:00Z", "UTC", "en-GB")).toBe("On since 9 Dec 2026. Signing in asks for a code from your app.");
    expect(authenticatorLine(true, null, "UTC")).toBe("Signing in asks for a code from your app.");
  });
});

describe("backupCodesPrintHtml", () => {
  it("prints the codes and escapes the account", () => {
    const html = backupCodesPrintHtml(["abcd-2345"], "a<b>@example.com", new Date("2026-11-04T12:00:00Z"));
    expect(html).toContain("abcd-2345");
    expect(html).toContain("a&#60;b&#62;@example.com");
    expect(html).not.toContain("<b>");
  });
});

describe("setupCodeError", () => {
  it("says wrong code first, then suspects an expired code and the phone's clock", () => {
    expect(setupCodeError("invalid_totp", 1)).toEqual({ text: "Wrong code. Enter the current code from your authenticator app.", clock: false });
    expect(setupCodeError("invalid_totp", 2)).toEqual({ text: "That code has run out. Codes change every 30 seconds; enter the one showing now.", clock: true });
    expect(setupCodeError("rate_limited", 5).clock).toBe(false);
  });
});

describe("turnOffWarning", () => {
  it("counts the backup codes that stop working", () => {
    expect(turnOffWarning(8)).toBe("Signing in will only need your email or passkey again, and your 8 backup codes stop working.");
    expect(turnOffWarning(1)).toMatch(/your 1 backup code stops working\.$/);
    expect(turnOffWarning(0)).toMatch(/and your backup codes stop working\.$/);
  });
});
