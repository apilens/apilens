import { describe, expect, it } from "vitest";
import { DEFAULT_LOG_RANGE, levelKey, logEndpoint, logsHref, logsParams, logsSearched, parseLogsQuery } from "./logs";

describe("parseLogsQuery", () => {
  it("defaults to the last hour, every level", () => {
    expect(parseLogsQuery({})).toEqual({ range: DEFAULT_LOG_RANGE, env: "", q: "", level: "", cursor: "", filters: [], cols: [], log: "" });
  });
  it("keeps known values and drops the rest", () => {
    expect(parseLogsQuery({ range: "24h", env: "prod", q: "  charge  ", level: "WARNING", cursor: "abc" })).toEqual({ range: "24h", env: "prod", q: "charge", level: "warning", cursor: "abc", filters: [], cols: [], log: "" });
    expect(parseLogsQuery({ range: "30d", level: "loud" })).toMatchObject({ range: DEFAULT_LOG_RANGE, level: "" });
  });
});

describe("logsParams", () => {
  it("turns the level into a threshold condition", () => {
    expect(logsParams(parseLogsQuery({ level: "warning", q: "x" }))).toEqual({ range: "1h", q: "x", filter: ["level:gte:warning"] });
  });
  it("leaves out what is not set", () => {
    expect(logsParams(parseLogsQuery({}))).toEqual({ range: "1h" });
  });
});

describe("logsHref", () => {
  it("drops defaults and starts again from the newest page on any change", () => {
    const q = parseLogsQuery({ range: "6h", cursor: "c1", q: "x" });
    expect(logsHref("orders", q, { level: "error" })).toBe("/project/orders/logs?range=6h&q=x&level=error");
    expect(logsHref("orders", q, { cursor: "c2" })).toBe("/project/orders/logs?range=6h&q=x&cursor=c2");
    expect(logsHref("orders")).toBe("/project/orders/logs");
  });
});

describe("helpers", () => {
  it("knows when the list is narrowed", () => {
    expect(logsSearched(parseLogsQuery({ range: "24h" }))).toBe(false);
    expect(logsSearched(parseLogsQuery({ level: "error" }))).toBe(true);
  });
  it("reads unknown levels as info", () => {
    expect(levelKey("CRITICAL")).toBe("critical");
    expect(levelKey("NOTICE")).toBe("info");
  });
  it("writes the request a log was written in", () => {
    expect(logEndpoint({ endpoint_method: "POST", endpoint_path: "/orders/{id}", status_code: 402 })).toBe("POST /orders/{id} · 402");
    expect(logEndpoint({ endpoint_method: "", endpoint_path: "", status_code: 0 })).toBe("");
  });
});

describe("conditions", () => {
  it("reads repeated filters and drops malformed ones", () => {
    const q = parseLogsQuery({ filter: ["logger:eq:orders", "nope", "attr.tenant:neq:acme", "logger:eq:orders"] });
    expect(q.filters).toEqual(["logger:eq:orders", "attr.tenant:neq:acme"]);
    expect(logsParams({ ...q, level: "error" }).filter).toEqual(["level:gte:error", "logger:eq:orders", "attr.tenant:neq:acme"]);
    expect(logsHref("p", q)).toBe("/project/p/logs?filter=logger%3Aeq%3Aorders&filter=attr.tenant%3Aneq%3Aacme");
  });
  it("words a pill", async () => {
    const { filterWords } = await import("./logs");
    expect(filterWords("attr.gateway:neq:stripe")).toBe("gateway ≠ stripe");
    expect(filterWords("attr.gateway:exists:true")).toBe("has gateway");
    expect(filterWords("message:contains:a:b")).toBe("message contains a:b");
  });
  it("replaces the opposite condition on the same value", async () => {
    const { withFilter } = await import("./logs");
    expect(withFilter(["logger:eq:orders", "x:eq:1"], "logger:neq:orders")).toEqual(["x:eq:1", "logger:neq:orders"]);
  });
  it("cuts text around matches, ignoring case", async () => {
    const { matchPieces } = await import("./logs");
    expect(matchPieces("Charge declined, charge", "CHARGE")).toEqual([
      { text: "Charge", match: true },
      { text: " declined, ", match: false },
      { text: "charge", match: true },
    ]);
    expect(matchPieces("abc", "")).toEqual([{ text: "abc", match: false }]);
  });
});

describe("drawer state", () => {
  it("keeps the page when a log opens, and starts again when the listing changes", () => {
    const q = parseLogsQuery({ cursor: "c1", col: ["gateway", "bad key"], log: "abc_-1" });
    expect(q.cols).toEqual(["gateway"]);
    expect(logsHref("p", q, { log: "zz" })).toBe("/project/p/logs?col=gateway&cursor=c1&log=zz");
    expect(logsHref("p", q, { q: "x" })).toBe("/project/p/logs?q=x&col=gateway&log=abc_-1");
    expect(logsParams(q).attr).toEqual(["gateway"]);
  });
  it("nests dotted attribute keys", async () => {
    const { attrTree } = await import("./logs");
    expect(attrTree({ "message.parameter.0": "42", gateway: "stripe", "message.template": "t" })).toEqual([
      { name: "gateway", key: "gateway", value: "stripe", children: [] },
      {
        name: "message",
        children: [
          { name: "parameter", children: [{ name: "0", key: "message.parameter.0", value: "42", children: [] }] },
          { name: "template", key: "message.template", value: "t", children: [] },
        ],
      },
    ]);
  });
});
