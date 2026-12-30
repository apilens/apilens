import { expect, it } from "vitest";
import { linePath } from "./chart-line";

it("runs through the middle of the bars and breaks where nothing was measured", () => {
  expect(linePath([0, 100, null, 50], 100, 10, 8, 120)).toBe("M4.0 120.0h0L14.0 0.0M34.0 60.0h0");
  expect(linePath([null, null], 1, 10, 8, 120)).toBe("");
});
