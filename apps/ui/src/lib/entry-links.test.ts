import { describe, expect, it } from "vitest";
import { entryHref, prefillEmail } from "./entry-links";

describe("prefillEmail", () => {
  it("takes a plausible address, trimmed, and the first of repeats", () => {
    expect(prefillEmail(" neel@acme.dev ")).toBe("neel@acme.dev");
    expect(prefillEmail(["neel@acme.dev", "x@y.io"])).toBe("neel@acme.dev");
  });

  it("ignores anything else", () => {
    for (const bad of [undefined, "", "neel", "<script>@x.io", `${"a".repeat(250)}@x.io`]) expect(prefillEmail(bad)).toBeUndefined();
  });
});

describe("entryHref", () => {
  it("keeps the email and next (G8)", () => {
    expect(entryHref("/sign-in", { email: "neel@acme.dev", next: "/acme/endpoints" })).toBe("/sign-in?email=neel%40acme.dev&next=%2Facme%2Fendpoints");
  });

  it("drops an unusable email or an off-site next", () => {
    expect(entryHref("/sign-in", { email: "nope", next: "//evil.example" })).toBe("/sign-in");
    expect(entryHref("/sign-up", { next: "/invite/abc" })).toBe("/sign-up?next=%2Finvite%2Fabc");
  });
});
