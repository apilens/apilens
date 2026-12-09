import { describe, expect, it } from "vitest";
import { ENTRY_EMAIL_ERROR, entryEmailError, entryTypo, isEntryEmail } from "./entry-email";

describe("entry email", () => {
  it("accepts a plausible work email and refuses the rest", () => {
    expect(isEntryEmail(" neel@acme.dev ")).toBe(true);
    for (const bad of ["", "neel", "neel@acme", "neel@acme.d", "ne el@acme.dev", "@acme.dev"]) expect(isEntryEmail(bad)).toBe(false);
  });

  it("says nothing until the field is checked (A1 empty, A2 not an email)", () => {
    expect(entryEmailError("", false)).toBeNull();
    expect(entryEmailError("", true)).toBe(ENTRY_EMAIL_ERROR);
    expect(entryEmailError("neel@acme", true)).toBe("Enter a work email like you@company.com.");
    expect(entryEmailError("neel@acme.dev", true)).toBeNull();
  });

  it("suggests a fix for a slipped domain until it is taken or waved away (A3)", () => {
    expect(entryTypo("neel@gmial.com", null)).toBe("neel@gmail.com");
    expect(entryTypo("neel@gmial.com", "neel@gmail.com")).toBeNull();
    expect(entryTypo("neel@gmail.com", null)).toBeNull();
    expect(entryTypo("neel@gmial", null)).toBeNull();
    expect(entryTypo("neel@acme.dev", null)).toBeNull();
  });
});
