import { describe, expect, it } from "vitest";
import { DEFAULT_LOG_RANGE, levelKey, logEndpoint, logsHref, logsParams, logsSearched, parseLogsQuery } from "./logs";

describe("parseLogsQuery", () => {
  it("defaults to the last hour, every level", () => {
    expect(parseLogsQuery({})).toEqual({ range: DEFAULT_LOG_RANGE, env: "", q: "", level: "", cursor: "" });
  });
  it("keeps known values and drops the rest", () => {
    expect(parseLogsQuery({ range: "24h", env: "prod", q: "  charge  ", level: "WARNING", cursor: "abc" })).toEqual({ range: "24h", env: "prod", q: "charge", level: "warning", cursor: "abc" });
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
