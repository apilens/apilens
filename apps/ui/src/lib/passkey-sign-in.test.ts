import { describe, expect, it } from "vitest";
import { PASSKEY_CANCELLED, afterPasskey, pickStatus } from "./passkey-sign-in";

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

describe("pickStatus", () => {
  it("says what the chooser row is doing", () => {
    expect(pickStatus("passkey", "today")).toBe("Waiting for your passkey…");
    expect(pickStatus("code", "today")).toBe("Sending a code…");
    expect(pickStatus(null, "3 days ago")).toBe("Last used 3 days ago");
  });
});
