import { describe, expect, it } from "vitest";
import { REMEMBER_COOKIE, rememberCookie, rememberFromCookie, rememberFromCookies } from "./remember-choice";

describe("remember choice", () => {
  it("keeps the long session unless the box was unchecked", () => {
    expect(rememberFromCookie(undefined)).toBe(true);
    expect(rememberFromCookie(null)).toBe(true);
    expect(rememberFromCookie("1")).toBe(true);
    expect(rememberFromCookie("0")).toBe(false);
  });

  it("records an unchecked box for half an hour and clears it when checked again", () => {
    expect(rememberCookie(false, true)).toBe(`${REMEMBER_COOKIE}=0; Max-Age=1800; Path=/; SameSite=Lax; Secure`);
    expect(rememberCookie(true, false)).toBe(`${REMEMBER_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`);
  });

  it("reads the choice back from document.cookie", () => {
    expect(rememberFromCookies("")).toBe(true);
    expect(rememberFromCookies("a=1; apilens_remember=0; b=2")).toBe(false);
    expect(rememberFromCookies("apilens_rememberx=0")).toBe(true);
  });
});
