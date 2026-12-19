import { describe, expect, it } from "vitest";
import type { LogRow, NamedApp } from "./identity";
import { LOG_MIN_LEVELS, MAX_DROP_RULES, canDropLikeThis, checkDropRule, checkLogPolicy, dropKindLabel, dropLikeThisHref, logPolicyError, logPolicyPath, minLevelLabel, proposedDrop } from "./log-policy";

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

describe("Drop logs like this", () => {
  const apps = [{ id: "app-1", slug: "api", name: "API" }] as NamedApp[];
  const log = (over: Partial<LogRow> = {}) => ({ app_id: "app-1", level: "INFO", severity_number: 9, message: "cache miss for user 42", ...over }) as LogRow;

  it("shows below ERROR, for users who can edit the app's settings", () => {
    for (const [level, severity_number] of [["TRACE", 1], ["DEBUG", 5], ["INFO", 9], ["WARNING", 13]] as const) {
      expect(canDropLikeThis(log({ level, severity_number }), true)).toBe(true);
    }
  });

  it("never shows on ERROR and above, and falls back to the level when the severity is missing", () => {
    expect(canDropLikeThis(log({ level: "ERROR", severity_number: 17 }), true)).toBe(false);
    expect(canDropLikeThis(log({ level: "CRITICAL", severity_number: 21 }), true)).toBe(false);
    expect(canDropLikeThis(log({ level: "ERROR", severity_number: 0 }), true)).toBe(false);
    expect(canDropLikeThis(log({ level: "INFO", severity_number: 0 }), true)).toBe(true);
  });

  it("hides from users who cannot edit, and when no rule could carry the message", () => {
    expect(canDropLikeThis(log(), false)).toBe(false);
    expect(canDropLikeThis(log({ message: "" }), true)).toBe(false);
    expect(canDropLikeThis(log({ message: " padded " }), true)).toBe(false);
    expect(canDropLikeThis(log({ message: "é".repeat(129) }), true)).toBe(false);
    expect(canDropLikeThis(log({ message: "x".repeat(256) }), true)).toBe(true);
  });

  it("links to the app's log policy with the exact message as a proposal", () => {
    const href = dropLikeThisHref("shop", apps, log({ message: 'say "hi": a&b=c\nnext' }));
    expect(href).toBe(`/project/shop/settings/log-policy?app=api&drop=${encodeURIComponent('say "hi": a&b=c\nnext')}`);
    const url = new URL(href as string, "http://x");
    expect(url.searchParams.get("drop")).toBe('say "hi": a&b=c\nnext');
  });

  it("has no link for an app that is not in the project or a message that cannot be proposed", () => {
    expect(dropLikeThisHref("shop", apps, log({ app_id: "other" }))).toBeNull();
    expect(dropLikeThisHref("shop", apps, log({ message: "" }))).toBeNull();
  });

  it("reads a proposal from the search, as an exact-message rule, and ignores bad input", () => {
    expect(proposedDrop({ drop: "cache miss" })).toEqual({ kind: "message_exact", pattern: "cache miss" });
    expect(proposedDrop({ drop: ["a", "b"] })).toEqual({ kind: "message_exact", pattern: "a" });
    for (const drop of [undefined, "", " ", " padded ", "x".repeat(257)]) {
      expect(proposedDrop({ drop })).toBeNull();
    }
  });
});
