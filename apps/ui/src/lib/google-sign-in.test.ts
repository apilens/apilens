import { describe, expect, it } from "vitest";
import { googleStartHref } from "./google-sign-in";

describe("googleStartHref", () => {
  const base = "http://localhost:29000/api/v1/auth/google/start";
  it("asks to be remembered and carries the destination", () => {
    expect(googleStartHref(base, "/invite/abc")).toBe(`${base}?remember=true&next=%2Finvite%2Fabc`);
  });
  it("leaves next out when there is none", () => {
    expect(googleStartHref(base, undefined)).toBe(`${base}?remember=true`);
  });
});
