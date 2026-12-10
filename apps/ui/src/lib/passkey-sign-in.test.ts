import { describe, expect, it } from "vitest";
import { PASSKEY_CANCELLED, PASSKEY_NOTICES, afterPasskey, passkeyFirst, pickStatus } from "./passkey-sign-in";

describe("afterPasskey", () => {
  it("C3: a cancelled prompt sends the code at once", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "prompt")).toEqual({ kind: "code", forget: false });
  });

  it("an unknown passkey from the prompt sends the code and forgets the shortcut", () => {
    expect(afterPasskey("passkey_unknown", "prompt")).toEqual({ kind: "code", forget: true });
  });

  it("C4: an unknown passkey from autofill says so and offers autofill again", () => {
    expect(afterPasskey("passkey_unknown", "autofill")).toEqual({
      kind: "stay",
      message: "No passkey for this account on this device. Use your email instead.",
      rearm: true,
    });
  });

  it("C5: a passkey that didn't verify says so", () => {
    expect(afterPasskey("passkey_failed", "autofill")).toEqual({
      kind: "stay",
      message: "That passkey didn’t work. Try again or use your email instead.",
      rearm: true,
    });
    expect(afterPasskey("passkey_failed", "prompt")).toEqual({ kind: "code", forget: false });
  });

  it("C6: offline or throttled keeps the passkey route and says why", () => {
    expect(afterPasskey("network_error", "prompt")).toEqual({
      kind: "stay",
      message: "Couldn’t reach APILens. Check your connection and try again.",
      rearm: false,
    });
    expect(afterPasskey("rate_limited", "prompt")).toMatchObject({ kind: "stay", message: "Too many attempts. Try again in a moment." });
  });

  it("stays quiet about autofill failures nobody asked for", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "autofill")).toEqual({ kind: "stay", message: null, rearm: false });
    expect(afterPasskey("network_error", "autofill")).toEqual({ kind: "stay", message: null, rearm: false });
  });
});

describe("afterPasskey from the button", () => {
  it("K3: a cancelled sheet sends nothing and says so over the field", () => {
    expect(afterPasskey(PASSKEY_CANCELLED, "button")).toEqual({ kind: "stay", message: null, rearm: true, notice: "button_cancelled" });
    expect(PASSKEY_NOTICES.button_cancelled).toBe("No passkey was used. Enter your email to get a code, or try the passkey again.");
  });

  it("never sends a code by itself", () => {
    for (const code of [PASSKEY_CANCELLED, "passkey_unknown", "passkey_failed", "network_error", "rate_limited", "server_error"]) {
      expect(afterPasskey(code, "button").kind).toBe("stay");
    }
  });

  it("an unknown or failed passkey says why under the field", () => {
    expect(afterPasskey("passkey_unknown", "button")).toMatchObject({ message: "No passkey for this account on this device. Use your email instead." });
  });
});

describe("passkeyFirst", () => {
  const device = [
    { email: "neel@acme.dev", at: 1, method: "passkey" as const },
    { email: "amit@acme.dev", at: 2, method: "email" as const },
  ];

  it("K4: Continue opens the passkey of an account this device signed in to with one", () => {
    expect(passkeyFirst("Neel@Acme.dev", device, { supported: true, failed: false })).toEqual(device[0]);
  });

  it("privacy: any other address gets the code, whatever the server knows", () => {
    expect(passkeyFirst("amit@acme.dev", device, { supported: true, failed: false })).toBeNull();
    expect(passkeyFirst("new@acme.dev", device, { supported: true, failed: false })).toBeNull();
  });

  it("not without WebAuthn, nor right after the passkey failed", () => {
    expect(passkeyFirst("neel@acme.dev", device, { supported: false, failed: false })).toBeNull();
    expect(passkeyFirst("neel@acme.dev", device, { supported: true, failed: true })).toBeNull();
  });
});

describe("pickStatus", () => {
  it("says what the chooser row is doing", () => {
    expect(pickStatus("passkey", "today")).toBe("Waiting for your passkey…");
    expect(pickStatus("code", "today")).toBe("Sending a code…");
    expect(pickStatus(null, "3 days ago")).toBe("Last used 3 days ago");
  });
});
