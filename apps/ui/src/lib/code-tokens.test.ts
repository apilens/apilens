import { describe, expect, it } from "vitest";
import { codeTokens } from "./code-tokens";

const kinds = (line: string) => codeTokens(line).filter((t) => t.kind !== "plain").map((t) => [t.kind, t.text]);

describe("codeTokens", () => {
  it("colours Python keywords, strings and numbers", () => {
    expect(kinds('raise PaymentGatewayError("payment gateway timed out after 3 retries")')).toEqual([
      ["kw", "raise"],
      ["str", '"payment gateway timed out after 3 retries"'],
    ]);
    expect(kinds("if len(out_of_stock) == 0:")).toEqual([
      ["kw", "if"],
      ["num", "0"],
    ]);
  });

  it("keeps a string's prefix and escapes with it", () => {
    expect(kinds(String.raw`x = f"a \"b\" {c}"`)).toEqual([["str", String.raw`f"a \"b\" {c}"`]]);
  });

  it("reads comments to the end of the line, in both styles", () => {
    expect(kinds("total = 1  # in cents")).toEqual([
      ["num", "1"],
      ["com", "# in cents"],
    ]);
    expect(kinds("const n = 2; // why")).toEqual([
      ["kw", "const"],
      ["num", "2"],
      ["com", "// why"],
    ]);
  });

  it("gives back the line whole", () => {
    const line = "  return await self.app(scope, receive, send)";
    expect(codeTokens(line).map((t) => t.text).join("")).toBe(line);
  });
});
