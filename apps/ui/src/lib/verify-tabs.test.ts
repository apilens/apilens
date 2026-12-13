import { describe, expect, it } from "vitest";
import { REMEMBERED_ACCOUNT_KEY } from "./remembered-account";
import { CODE_TTL_MS, codeStale, signedInElsewhere } from "./verify-tabs";

describe("codeStale", () => {
  const sent = Date.UTC(2026, 11, 10, 9, 0, 0);
  it("holds for 15 minutes from the send (or the last resend)", () => {
    expect(CODE_TTL_MS).toBe(15 * 60 * 1000);
    expect(codeStale(sent, sent + 14 * 60 * 1000)).toBe(false);
    expect(codeStale(sent, sent + CODE_TTL_MS)).toBe(true);
    expect(codeStale(sent, sent + 3 * 60 * 60 * 1000)).toBe(true);
  });
});

describe("signedInElsewhere", () => {
  const value = (v: unknown) => JSON.stringify(v);
  it("matches the remembered account naming this address", () => {
    expect(signedInElsewhere(REMEMBERED_ACCOUNT_KEY, value({ email: "Neel@acme.dev", at: 1 }), "neel@acme.dev")).toBe(true);
    expect(signedInElsewhere(REMEMBERED_ACCOUNT_KEY, value([{ email: "amit@acme.dev" }, { email: "neel@acme.dev" }]), "neel@acme.dev")).toBe(true);
  });

  it("ignores other keys, other addresses, removals and junk", () => {
    expect(signedInElsewhere("apilens.other", value({ email: "neel@acme.dev" }), "neel@acme.dev")).toBe(false);
    expect(signedInElsewhere(REMEMBERED_ACCOUNT_KEY, value({ email: "amit@acme.dev" }), "neel@acme.dev")).toBe(false);
    expect(signedInElsewhere(REMEMBERED_ACCOUNT_KEY, null, "neel@acme.dev")).toBe(false);
    expect(signedInElsewhere(REMEMBERED_ACCOUNT_KEY, "{not json", "neel@acme.dev")).toBe(false);
    expect(signedInElsewhere(null, value({ email: "neel@acme.dev" }), "neel@acme.dev")).toBe(false);
  });
});
