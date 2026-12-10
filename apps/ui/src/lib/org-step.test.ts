import { describe, expect, it } from "vitest";
import { ORG_ADDRESS_MAX, addressHelp, cleanedNote, finalAddress, orgAddress, typedAddress } from "./org-step";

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
