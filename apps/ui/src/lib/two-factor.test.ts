import { describe, expect, it, vi } from "vitest";
import {
  backupCodesReminder,
  checkTwoFactor,
  cleanBackupCode,
  cleanTotp,
  exchangeTwoFactor,
  isBackupCode,
  lastAttemptMessage,
  recoveryPendingMessage,
  secondFactorProof,
  signInAgainPath,
  spentBackupCodeMessage,
  startOverPath,
  twoFactorHint,
  twoFactorErrorMessage,
  passkeyRetryable,
  twoFactorPasskeyMessage,
  usedTwoFactorMessage,
  wrongTwoFactorMessage,
} from "./two-factor";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("exchangeTwoFactor", () => {
  it("posts the proof alone to the Route Handler (the pre-auth token stays in its cookie)", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(200, { ok: true, next: "/orgs" }));
    await exchangeTwoFactor({ code: "123456" }, fetcher);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("/api/auth/2fa/exchange");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("same-origin");
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ code: "123456" });

    await exchangeTwoFactor({ backup_code: "abcd-1234" }, fetcher);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ backup_code: "abcd-1234" });
  });

  it("signs in to the server's next, never off-origin", async () => {
    const ok = vi.fn<typeof fetch>(async () => json(200, { ok: true, next: "/acme/requests" }));
    expect(await exchangeTwoFactor({ code: "123456" }, ok)).toEqual({ kind: "signed_in", next: "/acme/requests" });
    for (const next of ["//evil.example", "https://evil.example", "/\\evil.example", undefined]) {
      const evil = vi.fn<typeof fetch>(async () => json(200, { ok: true, next }));
      expect(await exchangeTwoFactor({ code: "123456" }, evil)).toEqual({ kind: "signed_in", next: "/" });
    }
  });

  it("maps invalid_code and too_many_attempts by code", async () => {
    const wrong = vi.fn<typeof fetch>(async () => json(401, { ok: false, code: "invalid_code" }));
    expect(await exchangeTwoFactor({ code: "000000" }, wrong)).toEqual({ kind: "invalid_code" });
    const locked = vi.fn<typeof fetch>(async () => json(429, { ok: false, code: "too_many_attempts" }));
    expect(await exchangeTwoFactor({ code: "000000" }, locked)).toEqual({ kind: "too_many_attempts" });
  });

  it("asks to trust the browser only when told to", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(200, { ok: true, next: "/" }));
    await exchangeTwoFactor({ code: "123456", trust_browser: true }, fetcher);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ code: "123456", trust_browser: true });
  });

  it("tells a reused authenticator code from a wrong one", async () => {
    const used = vi.fn<typeof fetch>(async () => json(400, { ok: false, code: "code_used" }));
    expect(await exchangeTwoFactor({ code: "123456" }, used)).toEqual({ kind: "code_used" });
    const spent = vi.fn<typeof fetch>(async () => json(400, { ok: false, code: "backup_code_used" }));
    expect(await exchangeTwoFactor({ backup_code: "abcd-efgh" }, spent)).toEqual({ kind: "backup_code_used" });
  });

  it("treats a missing, expired or used pending sign-in as expired", async () => {
    for (const code of ["invalid_token", "2fa_session_expired"]) {
      const fetcher = vi.fn<typeof fetch>(async () => json(401, { ok: false, code }));
      expect(await exchangeTwoFactor({ code: "123456" }, fetcher)).toEqual({ kind: "expired" });
    }
  });

  it("reports network failures and unreachable identity as network", async () => {
    const offline = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await exchangeTwoFactor({ code: "123456" }, offline)).toEqual({ kind: "network" });
    for (const code of ["network_error", "timeout", "unavailable"]) {
      const fetcher = vi.fn<typeof fetch>(async () => json(502, { ok: false, code }));
      expect(await exchangeTwoFactor({ code: "123456" }, fetcher)).toEqual({ kind: "network" });
    }
    const proxy = vi.fn<typeof fetch>(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await exchangeTwoFactor({ code: "123456" }, proxy)).toEqual({ kind: "network" });
  });

  it("passes any other code through", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(422, { ok: false, code: "validation_failed" }));
    expect(await exchangeTwoFactor({ code: "12" }, fetcher)).toEqual({ kind: "error", code: "validation_failed" });
  });
});

describe("startOverPath", () => {
  it("goes to sign-in with the reason, carrying a same-origin next", () => {
    expect(startOverPath("2fa_locked")).toBe("/sign-in?reason=2fa_locked");
    expect(startOverPath("2fa_expired", "/")).toBe("/sign-in?reason=2fa_expired");
    expect(startOverPath("2fa_locked", "/acme/requests")).toBe("/sign-in?reason=2fa_locked&next=%2Facme%2Frequests");
    for (const next of ["//evil.example", "https://evil.example", "/\\evil.example"]) {
      expect(startOverPath("2fa_expired", next)).toBe("/sign-in?reason=2fa_expired");
    }
  });
});

describe("input cleaning", () => {
  it("keeps six digits of a TOTP code", () => {
    expect(cleanTotp("123 456")).toBe("123456");
    expect(cleanTotp("12-34-56-78")).toBe("123456");
    expect(cleanTotp("abc")).toBe("");
  });

  it("formats a backup code as xxxx-xxxx", () => {
    expect(cleanBackupCode("ABCD1234")).toBe("abcd-1234");
    expect(cleanBackupCode("abcd 1234")).toBe("abcd-1234");
    expect(cleanBackupCode("ab")).toBe("ab");
    expect(cleanBackupCode("abcd")).toBe("abcd");
    expect(cleanBackupCode("abcd-")).toBe("abcd");
    expect(cleanBackupCode("abcd-12345678")).toBe("abcd-1234");
    expect(isBackupCode("abcd-1234")).toBe(true);
    expect(isBackupCode("abcd-123")).toBe(false);
    expect(isBackupCode("abcd1234")).toBe(false);
  });
});

describe("copy", () => {
  it("counts attempts left", () => {
    expect(wrongTwoFactorMessage(false, 4)).toBe("Wrong code. 4 attempts left.");
    expect(wrongTwoFactorMessage(false, 1)).toBe("Wrong code. 1 attempt left.");
    expect(wrongTwoFactorMessage(true, 2)).toBe("That backup code didn’t work. 2 attempts left.");
    expect(wrongTwoFactorMessage(false, 0)).toBe("Wrong code.");
  });

  it("explains a reused authenticator code (T6)", () => {
    expect(usedTwoFactorMessage(3)).toBe("That code was just used. Wait for the next one in your app. 3 attempts left.");
    expect(usedTwoFactorMessage(1)).toMatch(/1 attempt left\.$/);
    expect(usedTwoFactorMessage(0)).toBe("That code was just used. Wait for the next one in your app.");
  });

  it("tells a spent backup code from a wrong one (W3, W4)", () => {
    expect(spentBackupCodeMessage(3)).toBe("That code was already used. Each code works once. 3 attempts left.");
    expect(spentBackupCodeMessage(0)).toBe("That code was already used. Each code works once.");
    expect(wrongTwoFactorMessage(true, 3)).toBe("That backup code didn’t work. 3 attempts left.");
  });

  it("explains a passkey that did not get through (P2, P3)", () => {
    expect(twoFactorPasskeyMessage("cancelled")).toBe("Passkey sign-in was cancelled.");
    expect(twoFactorPasskeyMessage("passkey_unknown")).toBe(
      "That passkey isn’t set up for this account. Use a code from your authenticator app instead.",
    );
    expect(twoFactorPasskeyMessage("network_error")).toBe("We couldn’t reach APILens. Check your connection and try again.");
    expect(twoFactorPasskeyMessage("whatever")).toMatch(/^Couldn’t sign in with a passkey/);
    expect(passkeyRetryable("cancelled")).toBe(true);
    expect(passkeyRetryable("passkey_unknown")).toBe(false);
  });

  it("explains validation per mode and falls back to a generic line", () => {
    expect(twoFactorErrorMessage("validation_failed", false)).toMatch(/6-digit/);
    expect(twoFactorErrorMessage("invalid_request", true)).toMatch(/backup code/);
    expect(twoFactorErrorMessage("internal_error", false)).toBe("Something went wrong checking your code. Try again.");
  });
});

describe("twoFactorHint", () => {
  it("shows nothing before any trouble", () => {
    expect(twoFactorHint({ backup: false, left: 5, streak: 0 })).toBeNull();
    expect(twoFactorHint({ backup: false, left: 4, streak: 1 })).toBeNull();
  });

  it("suspects the clock after two wrong authenticator codes in a row", () => {
    expect(twoFactorHint({ backup: false, left: 3, streak: 2 })).toBe("clock");
    expect(twoFactorHint({ backup: false, left: 2, streak: 3 })).toBe("clock");
    // Backup codes do not depend on the phone's clock.
    expect(twoFactorHint({ backup: true, left: 3, streak: 2 })).toBeNull();
  });

  it("warns before the last attempt, ahead of the clock hint", () => {
    expect(twoFactorHint({ backup: false, left: 1, streak: 4 })).toBe("last_attempt");
    expect(twoFactorHint({ backup: true, left: 1, streak: 0 })).toBe("last_attempt");
  });

  it("only suggests backup codes on the authenticator form", () => {
    expect(lastAttemptMessage(false)).toMatch(/Not sure\?$/);
    expect(lastAttemptMessage(true)).toBe("One more wrong code and you’ll need to sign in again.");
  });
});

describe("checkTwoFactor", () => {
  it("asks the status Route Handler and reads an active sign-in", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(200, { ok: true, next: "/acme", status: "active", attempts_left: 3, expires_in: 120 }));
    expect(await checkTwoFactor(fetcher)).toEqual({ kind: "active", attemptsLeft: 3, expiresIn: 120, trustAllowed: false });
    expect(fetcher.mock.calls[0][0]).toBe("/api/auth/2fa/status");
  });

  it("reads a timed-out sign-in as expired (T11)", async () => {
    expect(await checkTwoFactor(async () => json(200, { ok: true, next: "/", status: "expired" }))).toEqual({ kind: "expired" });
  });

  it("falls back to showing the form when there is no answer", async () => {
    expect(await checkTwoFactor(async () => Promise.reject(new TypeError("offline")))).toEqual({ kind: "unknown" });
    expect(await checkTwoFactor(async () => json(502, { ok: false, code: "network_error" }))).toEqual({ kind: "unknown" });
    expect(await checkTwoFactor(async () => new Response("<html>", { status: 200 }))).toEqual({ kind: "unknown" });
  });

  it("caps what it trusts from the answer", async () => {
    const odd = await checkTwoFactor(async () => json(200, { ok: true, status: "active", attempts_left: 99 }));
    expect(odd).toEqual({ kind: "active", attemptsLeft: 5, expiresIn: 0, trustAllowed: false });
  });

  it("offers trust only when the answer says so, and lands a trusted browser (T12)", async () => {
    const offered = await checkTwoFactor(async () => json(200, { ok: true, status: "active", attempts_left: 5, expires_in: 60, trust_allowed: true }));
    expect(offered).toMatchObject({ kind: "active", trustAllowed: true });
    expect(await checkTwoFactor(async () => json(200, { ok: true, status: "signed_in", next: "/acme" }))).toEqual({ kind: "signed_in", next: "/acme" });
    expect(await checkTwoFactor(async () => json(200, { ok: true, status: "signed_in", next: "//evil.example" }))).toEqual({ kind: "signed_in", next: "/" });
  });
});

describe("signInAgainPath", () => {
  it("goes back to sign-in, keeping a same-origin next only", () => {
    expect(signInAgainPath("/acme/settings")).toBe("/sign-in?next=%2Facme%2Fsettings");
    expect(signInAgainPath("/")).toBe("/sign-in");
    expect(signInAgainPath("//evil.example")).toBe("/sign-in");
    expect(signInAgainPath(null)).toBe("/sign-in");
  });
});

describe("backup codes reminder (W5, W6)", () => {
  it("reads the count left after a backup-code sign-in", async () => {
    const fetcher = async () => json(200, { ok: true, next: "/acme", backup_codes_remaining: 2 });
    expect(await exchangeTwoFactor({ backup_code: "abcd-efgh" }, fetcher)).toEqual({ kind: "signed_in", next: "/acme", backupCodesLeft: 2 });
    const plain = async () => json(200, { ok: true, next: "/acme" });
    expect(await exchangeTwoFactor({ code: "123456" }, plain)).toEqual({ kind: "signed_in", next: "/acme" });
    const odd = async () => json(200, { ok: true, next: "/acme", backup_codes_remaining: "2" });
    expect(await exchangeTwoFactor({ backup_code: "abcd-efgh" }, odd)).toEqual({ kind: "signed_in", next: "/acme" });
  });

  it("reminds with three or fewer left, and says so when none are", () => {
    expect(backupCodesReminder(undefined)).toBeNull();
    expect(backupCodesReminder(9)).toBeNull();
    expect(backupCodesReminder(4)).toBeNull();
    expect(backupCodesReminder(3)).toBe("low");
    expect(backupCodesReminder(1)).toBe("low");
    expect(backupCodesReminder(0)).toBe("none");
  });
});

describe("pending recovery on the 2FA step (R5)", () => {
  it("reads it from the status answer, ignoring junk", async () => {
    const at = "2026-12-10T14:58:00Z";
    const withIt = await checkTwoFactor(async () => json(200, { ok: true, status: "active", attempts_left: 5, recovery: { status: "pending", ready_at: at } }));
    expect(withIt).toMatchObject({ kind: "active", recovery: { ready: false, readyAt: Date.parse(at) } });
    const junk = await checkTwoFactor(async () => json(200, { ok: true, status: "active", recovery: { status: "nope", ready_at: at } }));
    expect(junk).not.toHaveProperty("recovery");
  });

  it("says when two-factor turns off, in the browser's zone", () => {
    const readyAt = Date.parse("2026-12-10T14:58:00Z");
    expect(recoveryPendingMessage({ ready: false, readyAt }, "UTC")).toBe(
      "Account recovery is pending. Two-factor turns off after 10 Dec, 14:58, from the link we email you.",
    );
    expect(recoveryPendingMessage({ ready: true, readyAt }, "UTC")).toMatch(/^Account recovery is ready\./);
  });
});

describe("secondFactorProof", () => {
  it("passes one well-formed code or backup code through", () => {
    expect(secondFactorProof({ code: "123456" })).toEqual({ ok: true, backup: false, proof: { code: "123456" } });
    expect(secondFactorProof({ backup_code: "abcd-2345" })).toEqual({ ok: true, backup: true, proof: { backup_code: "abcd-2345" } });
  });

  it("drops anything else the request carried", () => {
    expect(secondFactorProof({ backup_code: "abcd-2345", trust_browser: true })).toEqual({ ok: true, backup: true, proof: { backup_code: "abcd-2345" } });
  });

  it("refuses malformed proofs, saying which kind it was", () => {
    for (const bad of [null, undefined, "123456", {}, { code: "12" }, { code: 123456 }]) {
      expect(secondFactorProof(bad)).toMatchObject({ ok: false, backup: false });
    }
    for (const bad of [{ backup_code: "abcd" }, { backup_code: 1 }, { backup_code: "ABCD-2345" }, { code: "123456", backup_code: "abcd-2345" }]) {
      expect(secondFactorProof(bad)).toEqual({ ok: false, backup: true });
    }
  });
});
