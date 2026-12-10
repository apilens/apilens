import { describe, expect, it } from "vitest";
import { unsubscribeError } from "./unsubscribe";

describe("unsubscribeError", () => {
  it("says what went wrong for each code, and something for any other", () => {
    expect(unsubscribeError("invalid_token")).toMatch(/doesn't work/);
    expect(unsubscribeError("rate_limited")).toMatch(/Wait a minute/);
    expect(unsubscribeError(undefined)).toMatch(/Try again/);
    expect(unsubscribeError("internal")).toBe(unsubscribeError(undefined));
  });
});
