import { describe, expect, it } from "vitest";
import { alreadySignedInTarget } from "./already-signed-in";

describe("alreadySignedInTarget", () => {
  const LANDING = "/project/shop/traffic";

  it("sends a signed-in visitor on to where they were going", () => {
    expect(alreadySignedInTarget("/invite/abc", LANDING)).toBe("/invite/abc");
    expect(alreadySignedInTarget("/settings/sessions", LANDING)).toBe("/settings/sessions");
  });

  it("falls back to their landing page when nothing was asked for", () => {
    expect(alreadySignedInTarget(undefined, LANDING)).toBe(LANDING);
    expect(alreadySignedInTarget("", LANDING)).toBe(LANDING);
  });

  it("never bounces back to an auth page, which would loop", () => {
    for (const p of ["/sign-in", "/sign-up", "/verify", "/auth/2fa", "/auth/recovery", "/sign-in?next=%2Fsign-up", "/onboarding/welcome"]) {
      expect(alreadySignedInTarget(p, LANDING), p).toBe(LANDING);
    }
  });

  it("is not fooled by a path that merely starts with those words", () => {
    expect(alreadySignedInTarget("/sign-in-report", LANDING)).toBe("/sign-in-report");
    expect(alreadySignedInTarget("/verifying", LANDING)).toBe("/verifying");
  });
});
