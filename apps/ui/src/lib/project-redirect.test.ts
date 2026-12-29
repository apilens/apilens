import { describe, expect, it } from "vitest";
import { renamedPath, returnPath } from "./project-redirect";

describe("renamedPath", () => {
  it("keeps the page and query under the new slug", () => {
    expect(renamedPath("/project/shop/settings/danger", "shop", "shop-api")).toBe("/project/shop-api/settings/danger");
    expect(renamedPath("/project/shop/traffic?range=24h", "shop", "shop-api")).toBe("/project/shop-api/traffic?range=24h");
    expect(renamedPath("/project/shop", "shop", "shop-api")).toBe("/project/shop-api");
    expect(renamedPath("/project/shop?x=1", "shop", "shop-api")).toBe("/project/shop-api?x=1");
  });

  it("answers the project's root for anything that is not a path under the old slug", () => {
    expect(renamedPath(null, "shop", "shop-api")).toBe("/project/shop-api");
    expect(renamedPath("/project/shopping/traffic", "shop", "shop-api")).toBe("/project/shop-api");
    expect(renamedPath("/project/shop//evil.example", "shop", "shop-api")).toBe("/project/shop-api");
    expect(renamedPath("/project/shop/\\evil.example", "shop", "shop-api")).toBe("/project/shop-api");
    expect(renamedPath("/project/other/shop", "shop", "shop-api")).toBe("/project/shop-api");
    expect(renamedPath("/shop/traffic", "shop", "shop-api")).toBe("/project/shop-api");
  });
});

describe("returnPath", () => {
  it("keeps the query", () => {
    expect(returnPath("/project/shop/traces?env=all&min=500", "shop")).toBe("/project/shop/traces?env=all&min=500");
    expect(returnPath("/project/shop/traffic", "shop")).toBe("/project/shop/traffic");
  });

  it("drops the query of an address over 512 characters", () => {
    expect(returnPath(`/project/shop/traces?q=${"x".repeat(512)}`, "shop")).toBe("/project/shop/traces");
  });

  it("is the project without a path, or with one that leaves the app", () => {
    expect(returnPath(null, "shop")).toBe("/project/shop");
    expect(returnPath("", "shop")).toBe("/project/shop");
    expect(returnPath("//evil.example?x=1", "shop")).toBe("/project/shop");
  });
});
