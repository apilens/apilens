import { describe, expect, it } from "vitest";
import { aiHref, formatMs, parseAiQuery, unpricedNote } from "./ai-view";

describe("parseAiQuery and aiHref", () => {
  it("reads range, window, env and app, and writes them back", () => {
    const q = parseAiQuery({ range: "7d", env: "production", from: "2026-12-01T10:00:00Z", to: "2026-12-01T12:00:00Z", status: "5xx" });
    expect(q).toEqual({ range: "7d", from: "2026-12-01T10:00:00Z", to: "2026-12-01T12:00:00Z", env: "production", app: "" });
    expect(aiHref("shop", q)).toBe("/project/shop/ai?range=7d&from=2026-12-01T10%3A00%3A00Z&to=2026-12-01T12%3A00%3A00Z&env=production");
  });
  it("falls back to the default range and writes all environments", () => {
    expect(parseAiQuery({ range: "90d" }).range).toBe("24h");
    expect(aiHref("shop", { range: "24h", env: "" })).toBe("/project/shop/ai?range=24h&env=all");
  });
});

describe("formatMs", () => {
  it("reads milliseconds and seconds, and a dash for none", () => {
    expect(formatMs(420.4)).toBe("420 ms");
    expect(formatMs(1234)).toBe("1.2 s");
    expect(formatMs(12_500)).toBe("13 s");
    expect(formatMs(null)).toBe("–");
  });
});

describe("unpricedNote", () => {
  it("names the models the cost leaves out", () => {
    expect(unpricedNote([])).toBe("");
    expect(unpricedNote([{ provider: "openai", model: "acme-llm", calls: 1 }])).toBe("1 call to models without a known price is not in any cost: acme-llm (1).");
    const many = Array.from({ length: 7 }, (_, i) => ({ provider: "x", model: `m${i}`, calls: 2 }));
    expect(unpricedNote(many)).toBe("14 calls to models without a known price are not in any cost: m0 (2), m1 (2), m2 (2), m3 (2), m4 (2), and 2 more.");
  });
});
