import { describe, expect, it } from "vitest";
import { openingLead, switchingLead } from "./link-copy";

describe("magic-link copy", () => {
  it("names the address being opened when the link has one (V13)", () => {
    expect(openingLead("neel@acme.dev")).toBe("Opening APILens for the address below.");
    expect(openingLead(undefined)).toBe("Opening APILens.");
  });

  it("says who is signed out and who is signed in (V16)", () => {
    expect(switchingLead("amit@acme.dev", "neel@acme.dev")).toBe("Signing amit@acme.dev out on this device and signing in as neel@acme.dev.");
    expect(switchingLead("amit@acme.dev", undefined)).toBe("Signing amit@acme.dev out on this device and signing in with this link.");
  });
});
