import { describe, expect, it } from "vitest";
import { LOG_MIN_LEVELS, checkLogPolicy, logPolicyError, logPolicyPath, minLevelLabel } from "./log-policy";

describe("checkLogPolicy", () => {
  it("accepts every minimum from TRACE to ERROR, and none", () => {
    for (const min_level of ["", "TRACE", "DEBUG", "INFO", "WARNING", "ERROR"]) {
      expect(checkLogPolicy({ min_level })).toEqual({ ok: true, policy: { min_level } });
    }
  });

  it("refuses a minimum above ERROR and anything that is not a level", () => {
    for (const min_level of ["CRITICAL", "FATAL", "warning", 3, null, undefined]) {
      expect(checkLogPolicy({ min_level })).toMatchObject({ ok: false });
    }
    expect(checkLogPolicy(null)).toMatchObject({ ok: false });
    expect(checkLogPolicy("WARNING")).toMatchObject({ ok: false });
  });

  it("offers no level above ERROR", () => {
    expect(LOG_MIN_LEVELS.map((l) => l.value)).toEqual(["", "TRACE", "DEBUG", "INFO", "WARNING", "ERROR"]);
  });
});

describe("log policy sentences and paths", () => {
  it("names the minimum", () => {
    expect(minLevelLabel("")).toBe("Store every line");
    expect(minLevelLabel("WARNING")).toBe("WARNING and above");
  });

  it("builds the section path on an app", () => {
    expect(logPolicyPath("shop")).toBe("/project/shop/settings/log-policy");
    expect(logPolicyPath("shop", "api")).toBe("/project/shop/settings/log-policy?app=api");
  });

  it("answers a sentence per error code", () => {
    expect(logPolicyError("forbidden")).toBe("Only project admins can change the log policy.");
    expect(logPolicyError("invalid_request")).toMatch(/ERROR and above are always stored/);
    expect(logPolicyError("whatever")).toBe("Something went wrong. Try again in a moment.");
  });
});
