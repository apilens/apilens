import { describe, expect, it } from "vitest";
import { LOG_MIN_LEVELS, MAX_DROP_RULES, checkDropRule, checkLogPolicy, dropKindLabel, logPolicyError, logPolicyPath, minLevelLabel } from "./log-policy";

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

describe("drop rules", () => {
  it("accepts each kind and trims the pattern", () => {
    expect(checkDropRule({ kind: "logger", pattern: " urllib3 " }, [])).toEqual({ ok: true, rule: { kind: "logger", pattern: "urllib3" } });
    expect(checkDropRule({ kind: "message_exact", pattern: "cache miss" }, [])).toMatchObject({ ok: true });
    expect(checkDropRule({ kind: "message_glob", pattern: "health check *" }, [])).toMatchObject({ ok: true });
  });

  it("refuses an empty pattern, an unknown kind, an overlong pattern, a repeat and a 51st rule", () => {
    expect(checkDropRule({ kind: "logger", pattern: "  " }, [])).toMatchObject({ ok: false });
    expect(checkDropRule({ kind: "regex", pattern: "x" }, [])).toMatchObject({ ok: false });
    expect(checkDropRule({ kind: "logger", pattern: "a".repeat(257) }, [])).toMatchObject({ ok: false });
    expect(checkDropRule({ kind: "logger", pattern: "x" }, [{ kind: "logger", pattern: "x" }])).toMatchObject({ ok: false });
    const full = Array.from({ length: MAX_DROP_RULES }, (_, i) => ({ kind: "logger" as const, pattern: `l${i}` }));
    expect(checkDropRule({ kind: "logger", pattern: "new" }, full)).toMatchObject({ ok: false });
  });

  it("checks the rules of a policy and refuses one scoped to ERROR or above", () => {
    const drops = [{ kind: "logger", pattern: "urllib3" }, { kind: "message_glob", pattern: "health check *" }];
    expect(checkLogPolicy({ min_level: "", drops })).toEqual({ ok: true, policy: { min_level: "", drops } });
    expect(checkLogPolicy({ min_level: "", drops: [{ kind: "logger", pattern: "x", max_level: "ERROR" }] })).toMatchObject({ ok: false });
    expect(checkLogPolicy({ min_level: "", drops: [{ kind: "logger", pattern: "" }] })).toMatchObject({ ok: false });
    expect(checkLogPolicy({ min_level: "", drops: "x" })).toMatchObject({ ok: false });
  });

  it("names the kinds", () => {
    expect(dropKindLabel("message_glob")).toBe("Message glob");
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
