import { describe, expect, it } from "vitest";
import { parseTrafficQuery, trafficHref } from "./traffic";
import { trafficStateQuery, trafficViewQuery, trafficViewState } from "./traffic-views";

describe("Traffic saved views", () => {
  const id = "01a2b3ec-c392-7e6f-9e4d-7320f973ee12";

  it("keeps the page's filters, never the view it is on", () => {
    const q = parseTrafficQuery({ range: "24h", env: "production", status: "5xx", method: "post", view: id });
    const kept = trafficStateQuery(q);
    expect(kept).toContain("status=5xx");
    expect(kept).toContain("method=POST");
    expect(kept).not.toContain("view=");
  });

  it("drops what Traffic does not know when a view is stored", () => {
    expect(trafficViewQuery("range=7d&env=staging&bogus=1&status=9zz")).toBe("range=7d&env=staging");
  });

  it("reads a stored view back and links to it", () => {
    const v = { filter: { query: "range=6h&env=production&path=%2Forders" } };
    const s = trafficViewState(v);
    expect(s.range).toBe("6h");
    expect(s.path).toBe("/orders");
    expect(trafficHref("shop", { ...s, view: id })).toBe(`/project/shop/traffic?range=6h&env=production&path=%2Forders&view=${id}`);
  });

  it("keeps ?view= on every link, and only a UUID", () => {
    expect(parseTrafficQuery({ view: id }).view).toBe(id);
    expect(parseTrafficQuery({ view: "nope" }).view).toBeUndefined();
    expect(trafficHref("shop", { range: "24h", env: "", view: id })).toContain(`view=${id}`);
  });
});
