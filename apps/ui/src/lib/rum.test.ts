import { describe, expect, it } from "vitest";
import { formatVital, parseRumQuery, rumHref, vitalHint } from "./rum";

describe("parseRumQuery", () => {
  it("defaults to the last 24 hours across environments", () => {
    expect(parseRumQuery({})).toEqual({ range: "24h", env: "" });
  });

  it("reads what the URL names and ignores what it does not know", () => {
    expect(parseRumQuery({ range: "7d", env: "staging" })).toEqual({ range: "7d", env: "staging" });
    expect(parseRumQuery({ range: "30d", env: ["production", "staging"] })).toEqual({ range: "24h", env: "production" });
  });
});

describe("rumHref", () => {
  const q = parseRumQuery({ env: "staging" });
  it("keeps the state and leaves the defaults out", () => {
    expect(rumHref("shop", parseRumQuery({}))).toBe("/project/shop/rum");
    expect(rumHref("shop", q)).toBe("/project/shop/rum?env=staging");
    expect(rumHref("shop", q, { range: "1h" })).toBe("/project/shop/rum?range=1h&env=staging");
    expect(rumHref("shop", q, { env: "" })).toBe("/project/shop/rum");
  });
});

describe("formatVital", () => {
  it("writes timings in milliseconds, then seconds", () => {
    expect(formatVital("ttfb", 84.2)).toBe("84 ms");
    expect(formatVital("lcp", 999.4)).toBe("999 ms");
    expect(formatVital("lcp", 1830.5)).toBe("1.83 s");
    expect(formatVital("inp", 0)).toBe("0 ms");
  });

  it("writes CLS as a score", () => {
    expect(formatVital("cls", 0.175)).toBe("0.175");
    expect(formatVital("cls", 0.05)).toBe("0.05");
    expect(formatVital("cls", 0)).toBe("0");
    expect(formatVital("cls", 0.12345)).toBe("0.123");
  });
});

describe("vitalHint", () => {
  it("says the rating and what it is computed from", () => {
    expect(vitalHint("needs_improvement", 1234)).toBe("Needs improvement · 75th percentile of 1,234 page views");
    expect(vitalHint("good", 1)).toBe("Good · 75th percentile of 1 page view");
  });
});
