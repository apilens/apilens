import { describe, expect, it } from "vitest";
import { MAX_NAME_LENGTH, checkNames, nameError } from "./sign-up-names";

describe("sign-up names", () => {
  it("requires a first name (G5)", () => {
    expect(nameError("", true)).toBe("Enter your first name.");
    expect(nameError("   ", true)).toBe("Enter your first name.");
    expect(checkNames({ first: "", last: "Bhatt" })).toEqual({ first: "Enter your first name.", last: null, ok: false });
  });

  it("leaves the last name optional", () => {
    expect(checkNames({ first: "Neel", last: "" })).toEqual({ first: null, last: null, ok: true });
  });

  it("caps each name at 100 characters after trimming (G6)", () => {
    const long = "a".repeat(MAX_NAME_LENGTH + 1);
    expect(nameError(long, true)).toBe("Use 100 characters or fewer.");
    expect(checkNames({ first: "Neel", last: long })).toMatchObject({ last: "Use 100 characters or fewer.", ok: false });
    expect(nameError(`  ${"a".repeat(MAX_NAME_LENGTH)}  `, true)).toBeNull();
  });

  it("counts characters, not UTF-16 units", () => {
    expect(nameError("😀".repeat(MAX_NAME_LENGTH), true)).toBeNull();
  });
});
