import { describe, expect, it } from "vitest";
import { ORG_ADDRESS_MAX, addressHelp, addressProblem, createFailure, nameCounter, nameProblem, scriptSuggestions, cleanedNote, deletedNotice, finalAddress, orgAddress, sameDomainCallout, suggestionsLabel, takenMessage, typedAddress } from "./org-step";

describe("orgAddress", () => {
  it.each([
    ["Acme", "acme"],
    ["Neel's org", "neels-org"],
    ["  ACME, Inc.  ", "acme-inc"],
    ["東京チーム", ""],
  ])("%s → %s", (name, address) => {
    expect(orgAddress(name)).toBe(address);
  });

  it("O16: a long name is cut at a word break within 63", () => {
    const name = "Acme International Holdings for Developer Tooling and Platform Engineering";
    const a = orgAddress(name);
    expect(a).toBe("acme-international-holdings-for-developer-tooling-and-platform");
    expect(a.length).toBeLessThanOrEqual(ORG_ADDRESS_MAX);
    expect(orgAddress("a".repeat(80))).toBe("a".repeat(63));
  });
});

describe("typing an address (O11)", () => {
  it("cleans as you type, keeping one trailing hyphen for the next word", () => {
    expect(typedAddress("Acme ")).toBe("acme-");
    expect(typedAddress("Acme Labs!!")).toBe("acme-labs-");
    expect(typedAddress("--acme--labs")).toBe("acme-labs");
    expect(finalAddress(typedAddress("Acme Labs!!"))).toBe("acme-labs");
  });

  it("says what cleaning made of it", () => {
    expect(cleanedNote("Acme Labs!!", "acme-labs")).toBe("You typed “Acme Labs!!”, saved as acme-labs.");
    expect(cleanedNote("acme-labs", "acme-labs")).toBeNull();
    expect(cleanedNote("acme-", "acme")).toBeNull();
    expect(cleanedNote("", "acme")).toBeNull();
  });
});

describe("addressHelp", () => {
  it("O10: explains the rule; O12: says it stopped following the name", () => {
    expect(addressHelp({ following: true, renamedSinceEdit: false })).toMatch(/^Lower-case letters/);
    expect(addressHelp({ following: false, renamedSinceEdit: true })).toBe("Not following the name since you edited it.");
  });
});

describe("taken, reserved and restore copy", () => {
  const base = { address: "acme", host: "apilens.ai", name: "Acme" };
  it("O5: taken by another organization; the name can stay", () => {
    expect(takenMessage(base)).toBe("apilens.ai/org/acme belongs to another organization. Your name can stay Acme; pick a free address.");
  });
  it("O9: taken while creating", () => {
    expect(takenMessage({ ...base, raced: true })).toBe("Someone just took that address. Pick another one.");
  });
  it("O13: reserved", () => {
    expect(takenMessage({ ...base, address: "admin", reason: "reserved" })).toBe("admin is reserved by APILens.");
  });
  it("O7: colleagues on the same domain", () => {
    expect(takenMessage({ ...base, sameDomain: true })).toBe("That address is taken.");
    expect(suggestionsLabel(true)).toBe("Or create a separate organization at");
    expect(suggestionsLabel(false)).toBe("Free addresses that still say who you are");
    expect(sameDomainCallout({ address: "acme", host: "apilens.ai", email: "neel@acme.dev" }).text).toBe(
      "An organization at apilens.ai/org/acme uses acme.dev addresses. Ask its admin to invite you instead of starting a separate one.",
    );
  });
  it("O8: your deleted organization, with the days left", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    expect(deletedNotice({ name: "Acme", deleted_at: "2026-12-08T10:00:00Z", restore_before: "2026-12-15T10:00:00Z" }, now)).toBe(
      "You deleted Acme 2 days ago. You can restore it with its projects for 5 more days.",
    );
    expect(deletedNotice({ name: "Acme", deleted_at: "2026-12-10T10:00:00Z", restore_before: "2026-12-10T20:00:00Z" }, now)).toBe(
      "You deleted Acme today. You can restore it with its projects for 1 more day.",
    );
  });
});

describe("name, script and error states", () => {
  it("O15, O18: too short or only spaces", () => {
    expect(nameProblem("A")).toBe("Use at least 2 characters.");
    expect(nameProblem("   ")).toBe("Enter a name for your organization.");
    expect(nameProblem("Acme")).toBeNull();
    expect(nameProblem("東京")).toBeNull();
  });

  it("O16: counts from 80", () => {
    expect(nameCounter("a".repeat(79))).toBeNull();
    expect(nameCounter("a".repeat(100))).toBe("100 / 100");
  });

  it("O14, O17: address too short, or none from the name", () => {
    expect(addressProblem("a", "Acme")).toBe("Use at least 2 characters.");
    expect(addressProblem("", "東京チーム")).toBe("This name has no letters we can use in a link. Pick an address:");
    expect(addressProblem("acme", "Acme")).toBeNull();
  });

  it("O17: offers addresses from the email and the name", () => {
    expect(scriptSuggestions("neel@acme.dev", "Neel Bhatt")).toEqual(["acme", "neel-team", "neel-org"]);
    expect(scriptSuggestions("neel@gmail.com", "東京")).toEqual(["neel-org"]);
  });

  it("O20: one sentence that keeps what was typed", () => {
    expect(createFailure("Acme", "network_error")).toBe("We couldn’t create Acme. Check your connection and try again.");
    expect(createFailure("Acme", "server_error")).toBe("We couldn’t create Acme. Try again in a moment.");
  });
});
