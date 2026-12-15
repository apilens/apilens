import { describe, expect, it } from "vitest";
import { VITALS, formatVital, parseRumQuery, ratingTone, rumHref, scoreRating, vitalRating } from "./rum";

describe("Real users URL state", () => {
  it("reads the range and environment, with defaults for anything unknown", () => {
    expect(parseRumQuery({})).toEqual({ range: "24h", env: "" });
    expect(parseRumQuery({ range: "7d", env: "staging" })).toEqual({ range: "7d", env: "staging" });
    expect(parseRumQuery({ range: "30d", env: ["a", "b"] })).toEqual({ range: "24h", env: "a" });
  });

  it("links the overview with the defaults left out", () => {
    expect(rumHref("shop")).toBe("/project/shop/rum");
    expect(rumHref("shop", { range: "24h", env: "" })).toBe("/project/shop/rum");
    expect(rumHref("shop", { range: "1h", env: "production" })).toBe("/project/shop/rum?range=1h&env=production");
    expect(rumHref("shop", { range: "1h", env: "production" }, { env: "" })).toBe("/project/shop/rum?range=1h");
  });
});

describe("vitals", () => {
  it("lists the five vitals in score order with the web-vitals thresholds", () => {
    expect(VITALS.map((v) => [v.name, v.good, v.poor])).toEqual([
      ["LCP", 2500, 4000],
      ["INP", 200, 500],
      ["CLS", 0.1, 0.25],
      ["FCP", 1800, 3000],
      ["TTFB", 800, 1800],
    ]);
  });

  it("rates a p75 good up to the good threshold and poor past the poor one", () => {
    expect(vitalRating("LCP", 2500)).toBe("good");
    expect(vitalRating("LCP", 2501)).toBe("needs-improvement");
    expect(vitalRating("LCP", 4000)).toBe("needs-improvement");
    expect(vitalRating("LCP", 4001)).toBe("poor");
    expect(vitalRating("INP", 180)).toBe("good");
    expect(vitalRating("INP", 520)).toBe("poor");
    expect(vitalRating("CLS", 0.1)).toBe("good");
    expect(vitalRating("CLS", 0.18)).toBe("needs-improvement");
    expect(vitalRating("CLS", 0.3)).toBe("poor");
    expect(vitalRating("TTFB", 900)).toBe("needs-improvement");
  });

  it("writes CLS as a score and the rest as a time", () => {
    expect(formatVital("CLS", 0.083)).toBe("0.08");
    expect(formatVital("CLS", 0)).toBe("0.00");
    expect(formatVital("LCP", 2430)).toBe("2.43 s");
    expect(formatVital("INP", 180)).toBe("180 ms");
    expect(formatVital("TTFB", undefined)).toBe("–");
  });

  it("rates the score as the vitals are rated", () => {
    expect(scoreRating(100)).toBe("good");
    expect(scoreRating(90)).toBe("good");
    expect(scoreRating(89)).toBe("needs-improvement");
    expect(scoreRating(50)).toBe("needs-improvement");
    expect(scoreRating(49)).toBe("poor");
  });

  it("colours only what needs work", () => {
    expect(ratingTone("good")).toBeUndefined();
    expect(ratingTone("needs-improvement")).toBe("ro-warn");
    expect(ratingTone("poor")).toBe("ro-poor");
  });
});
