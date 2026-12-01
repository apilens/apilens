import { describe, expect, it } from "vitest";
import { aiHref, parseAiQuery, unpricedNote } from "./ai-view";

describe("parseAiQuery and aiHref", () => {
  it("reads range, window, env and app, and writes them back", () => {
    const app = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
    const q = parseAiQuery({ range: "7d", env: "production", from: "2026-12-01T10:00:00Z", to: "2026-12-01T12:00:00Z", app, status: "5xx" });
    expect(q).toEqual({ range: "7d", from: "2026-12-01T10:00:00Z", to: "2026-12-01T12:00:00Z", env: "production", app });
    expect(aiHref("shop", q)).toBe(`/project/shop/ai?range=7d&from=2026-12-01T10%3A00%3A00Z&to=2026-12-01T12%3A00%3A00Z&env=production&app=${app}`);
  });
  it("writes no window without both ends", () => {
    expect(aiHref("shop", { range: "1h", from: "2026-12-01T10:00:00Z", to: "" })).toBe("/project/shop/ai?range=1h");
  });
  it("falls back to the default range and writes all environments", () => {
    expect(parseAiQuery({ range: "90d" }).range).toBe("24h");
    expect(aiHref("shop", { range: "24h", env: "" })).toBe("/project/shop/ai?range=24h&env=all");
  });
});

describe("unpricedNote", () => {
  it("names the models the cost leaves out", () => {
    expect(unpricedNote([], 0)).toBe("");
    expect(unpricedNote([{ provider: "openai", model: "acme-llm", calls: 1 }], 1)).toBe("1 call to models without a known price is not in any cost: acme-llm (1).");
    // The API lists at most ten models; the count is every unpriced call.
    const many = Array.from({ length: 10 }, (_, i) => ({ provider: "x", model: `m${i}`, calls: 2 }));
    expect(unpricedNote(many, 31)).toBe("31 calls to models without a known price are not in any cost: m0 (2), m1 (2), m2 (2), m3 (2), m4 (2), and others.");
  });
});
