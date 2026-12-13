import { describe, expect, it } from "vitest";
import { CODE_LENGTH, completesCode, normaliseCode } from "./code-input";

describe("normaliseCode", () => {
  it("keeps typed digits", () => {
    expect(normaliseCode("482")).toBe("482");
  });

  it("strips spaces, dashes and words from a paste", () => {
    expect(normaliseCode("482 913")).toBe("482913");
    expect(normaliseCode("482-913")).toBe("482913");
    expect(normaliseCode("Your APILens code is 482913.")).toBe("482913");
    expect(normaliseCode("\t482913\n")).toBe("482913");
  });

  it("stops at six digits", () => {
    expect(normaliseCode("4829131234")).toBe("482913");
    expect(normaliseCode("12345678", 8)).toBe("12345678");
  });

  it("reads full-width digits as ASCII", () => {
    expect(normaliseCode("４８２９１３")).toBe("482913");
  });

  it("is empty when there are no digits", () => {
    expect(normaliseCode("")).toBe("");
    expect(normaliseCode("abc-def")).toBe("");
  });
});

describe("completesCode", () => {
  it("is true only on the entry that fills the last box", () => {
    expect(completesCode("48291", "482913")).toBe(true);
    expect(completesCode("", "482913")).toBe(true); // a paste
    expect(completesCode("482913", "482913")).toBe(false); // already full: no second submit
    expect(completesCode("4829", "48291")).toBe(false);
  });

  it("uses six as the default length", () => {
    expect(CODE_LENGTH).toBe(6);
  });
});
