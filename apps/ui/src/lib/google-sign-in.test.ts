import { describe, expect, it } from "vitest";
import { googleStartHref } from "./google-sign-in";
import { viaSignInStart } from "./sign-in-start-href";

describe("googleStartHref", () => {
  const base = "http://localhost:29000/api/v1/auth/google/start";
  it("asks to be remembered and carries the destination", () => {
    expect(googleStartHref(base, "/invite/abc")).toBe(viaSignInStart(`${base}?remember=true&next=%2Finvite%2Fabc`));
  });
  it("leaves next out when there is none", () => {
    expect(googleStartHref(base, undefined)).toBe(viaSignInStart(`${base}?remember=true`));
  });
  it("starts through /auth/start, which binds the sign-in to this browser (#1278 M5)", () => {
    expect(googleStartHref(base, undefined)).toBe(`/auth/start?to=${encodeURIComponent(`${base}?remember=true`)}`);
  });
});
