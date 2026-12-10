import { describe, expect, it } from "vitest";
import {
  PASSKEY_CANCELLED,
  PASSKEY_NOTICES,
  accountMismatch,
  afterPasskey,
  mismatchCopy,
  continueRoute,
  passkeyFirst,
  pickStatus,
  ssoPasskeyNotice,
} from "./passkey-sign-in";

describe("afterPasskey", () => {
  it("K5: a cancelled prompt sends nothing; the code and the passkey again are offered", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "prompt")).toEqual({
      message: null,
      notice: "prompt_cancelled",
      rearm: true,
      codeFirst: true,
      retry: true,
    });
    expect(PASSKEY_NOTICES.prompt_cancelled).toBe("Passkey cancelled. We haven’t sent a code yet.");
  });

  it("cancel never sends a code: the button stays put, Continue asks first", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "button").codeFirst).toBeUndefined();
    expect(afterPasskey(PASSKEY_CANCELLED, "autofill")).toEqual({ message: null, rearm: false });
    expect(afterPasskey(PASSKEY_CANCELLED, "prompt").codeFirst).toBe(true);
  });

  it("C4: an unknown passkey from the prompt offers the code and forgets the shortcut", () => {
    expect(afterPasskey("passkey_unknown", "prompt")).toEqual({
      message: "No passkey for this account on this device. Use your email instead.",
      rearm: true,
      forget: true,
      codeFirst: true,
    });
  });

  it("C4: an unknown passkey from autofill says so and offers autofill again", () => {
    expect(afterPasskey("passkey_unknown", "autofill")).toEqual({
      message: "No passkey for this account on this device. Use your email instead.",
      rearm: true,
    });
  });

  it("C5: a passkey that didn't verify says so", () => {
    expect(afterPasskey("passkey_failed", "autofill")).toEqual({
      message: "That passkey didn’t work. Try again or use your email instead.",
      rearm: true,
    });
    expect(afterPasskey("passkey_failed", "prompt")).toEqual({
      message: "That passkey didn’t work. Try again or use your email instead.",
      rearm: true,
      codeFirst: true,
      retry: true,
    });
  });

  it("C6: offline or throttled keeps the passkey route and says why", () => {
    expect(afterPasskey("network_error", "prompt")).toEqual({
      message: "Couldn’t reach APILens. Check your connection and try again.",
      rearm: false,
    });
    expect(afterPasskey("rate_limited", "prompt")).toMatchObject({ message: "Too many attempts. Try again in a moment." });
  });

  it("stays quiet about autofill failures nobody asked for", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "autofill")).toEqual({ message: null, rearm: false });
    expect(afterPasskey("network_error", "autofill")).toEqual({ message: null, rearm: false });
  });
});

describe("afterPasskey from the button", () => {
  it("K3: a cancelled sheet sends nothing and says so over the field", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "button")).toEqual({ message: null, rearm: true, notice: "button_cancelled" });
    expect(PASSKEY_NOTICES.button_cancelled).toBe("No passkey was used. Enter your email to get a code, or try the passkey again.");
  });

  it("keeps the passkey route: the field's autofill comes back after any failure", () => {
    for (const code of [PASSKEY_CANCELLED, "passkey_unknown", "passkey_failed", "network_error", "rate_limited", "server_error"]) {
      expect(afterPasskey(code, "button")).toMatchObject({ rearm: true });
      expect(afterPasskey(code, "button").codeFirst).toBeUndefined();
    }
  });

  it("an unknown or failed passkey says why under the field", () => {
    expect(afterPasskey("passkey_unknown", "button")).toMatchObject({ message: "No passkey for this account on this device. Use your email instead." });
  });
});

describe("passkeyFirst", () => {
  const device = [
    { email: "neel@acme.dev", at: 1, method: "passkey" as const, onDevice: true as const },
    { email: "amit@acme.dev", at: 2, method: "email" as const },
    { email: "phone@acme.dev", at: 3, method: "passkey" as const },
  ];

  it("K4: Continue opens the passkey of an account this device signed in to with one", () => {
    expect(passkeyFirst("Neel@Acme.dev", device, { supported: true, failed: false })).toEqual(device[0]);
  });

  it("privacy: any other address gets the code, whatever the server knows", () => {
    expect(passkeyFirst("amit@acme.dev", device, { supported: true, failed: false })).toBeNull();
    expect(passkeyFirst("new@acme.dev", device, { supported: true, failed: false })).toBeNull();
  });

  it("a passkey on a phone or a security key, or remembered before that was known, gets the code", () => {
    expect(passkeyFirst("phone@acme.dev", device, { supported: true, failed: false })).toBeNull();
  });

  it("not without WebAuthn, nor right after the passkey failed", () => {
    expect(passkeyFirst("neel@acme.dev", device, { supported: false, failed: false })).toBeNull();
    expect(passkeyFirst("neel@acme.dev", device, { supported: true, failed: true })).toBeNull();
  });
});

describe("continueRoute", () => {
  const base = { remembered: false, immediate: false, codeNow: false, signup: false, failed: false };

  it("K4: a remembered passkey stored here opens its prompt", () => {
    expect(continueRoute({ ...base, remembered: true })).toBe("prompt");
    expect(continueRoute({ ...base, remembered: true, immediate: true })).toBe("prompt");
  });

  it("K4b: Chrome checks this device for any other address", () => {
    expect(continueRoute({ ...base, immediate: true })).toBe("check");
  });

  it("everyone else, sign up, a code asked for, or a passkey that just failed: the code", () => {
    expect(continueRoute(base)).toBe("code");
    expect(continueRoute({ ...base, immediate: true, signup: true })).toBe("code");
    expect(continueRoute({ ...base, immediate: true, codeNow: true })).toBe("code");
    expect(continueRoute({ ...base, remembered: true, codeNow: true })).toBe("code");
    expect(continueRoute({ ...base, immediate: true, failed: true })).toBe("code");
  });
});

describe("account mismatch (K6)", () => {
  it("asks which account when the passkey is another account's than the typed one", () => {
    const res = { ok: false as const, code: "passkey_account_mismatch", email: "amit@gmail.com" };
    expect(accountMismatch(res, " neel@acme.dev ")).toEqual({ typed: "neel@acme.dev", account: "amit@gmail.com" });
    expect(mismatchCopy("neel@acme.dev", "amit@gmail.com")).toEqual({
      title: "Sign in as amit@gmail.com?",
      lead: "You typed neel@acme.dev, but the passkey you picked is for amit@gmail.com.",
      confirm: "Continue as amit@gmail.com",
      code: "Email neel@acme.dev a code instead",
    });
  });

  it("is no question without a typed address, a named account or that code", () => {
    expect(accountMismatch({ ok: false, code: "passkey_account_mismatch", email: "amit@gmail.com" }, "")).toBeNull();
    expect(accountMismatch({ ok: false, code: "passkey_account_mismatch" }, "neel@acme.dev")).toBeNull();
    expect(accountMismatch({ ok: false, code: "passkey_failed", email: "amit@gmail.com" }, "neel@acme.dev")).toBeNull();
  });
});

describe("afterPasskey on the code page (K8, K9)", () => {
  it("K9: a cancelled passkey keeps the code and says so", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "verify")).toEqual({ message: null, rearm: false, notice: "verify_cancelled" });
    expect(PASSKEY_NOTICES.verify_cancelled).toBe("No passkey was used. The code we emailed still works.");
  });

  it("says why any other passkey failure did not sign in", () => {
    expect(afterPasskey("passkey_failed", "verify")).toEqual({
      message: "That passkey didn’t work. Try again or use your email instead.",
      rearm: false,
    });
  });
});

describe("SSO-enforced domain (K7)", () => {
  it("names the organization and the account the passkey was refused for", () => {
    expect(ssoPasskeyNotice("Acme", "neel@acme.dev")).toBe("Acme requires single sign-on, so passkeys can’t be used for neel@acme.dev.");
  });
});

describe("pickStatus", () => {
  it("says what the chooser row is doing", () => {
    expect(pickStatus("passkey", "today")).toBe("Waiting for your passkey…");
    expect(pickStatus("code", "today")).toBe("Sending a code…");
    expect(pickStatus(null, "3 days ago")).toBe("Last used 3 days ago");
  });
});
