import { describe, expect, it } from "vitest";
import { maskSecret } from "./mask";

describe("maskSecret", () => {
  it("keeps the prefix and the last five characters", () => {
    expect(maskSecret("apl_live_WMYZ5A062FTl8IO_ZtH7KaLJlzk7ynBHt4ZtWiwM")).toBe(`apl_live_${"•".repeat(16)}tWiwM`);
  });
  it("hides short values completely", () => {
    expect(maskSecret("apl_live_abc")).toBe("•".repeat(12));
    expect(maskSecret("short")).toBe("•••••");
  });
  it("masks values without a prefix", () => {
    expect(maskSecret("abcdefghijklmnopqrstuvwxyz")).toBe(`${"•".repeat(16)}vwxyz`);
  });
});
