import { describe, expect, it } from "vitest";
import { isTyped, traceOptions, tracePills, withoutFilters } from "./trace-filter-bar";
import { parseTracesQuery } from "./traces";

const href = (q: { path: string; consumer: string; outcome: string; minMs: number }) => `/t?path=${q.path}&consumer=${q.consumer}&status=${q.outcome}&min=${q.minMs || ""}`;
const APP = "0b9f3c2e-1d4a-4c5b-8e6f-7a8b9c0d1e2f";

describe("the Traces filter bar", () => {
  it("shows each filter in force as a pill whose × leads to the page without it", () => {
    const q = parseTracesQuery({ method: "GET", path: "/orders", status: "error", consumer: "c1" }, "production");
    const pills = tracePills(q, href, new Map([["c1", "Acme"]]));
    expect(pills.map((p) => [p.key, p.op, p.value, p.mono])).toEqual([
      ["endpoint", "=", "GET /orders", true],
      ["outcome", "=", "Failed", false],
      ["consumer", "=", "Acme", false],
    ]);
    expect(pills[0].without).toContain("path=&");
    expect(pills[2].without).toContain("consumer=&");
  });

  it("lists a field's fixed values with the one in force ticked", () => {
    const q = parseTracesQuery({ status: "error" }, "");
    const options = traceOptions("outcome", q, href);
    expect(options.find((o) => o.on)?.value).toBe("error");
    expect(options.every((o) => o.href.startsWith("/t?"))).toBe(true);
  });

  it("lists read values for a field without fixed ones", () => {
    const q = parseTracesQuery({}, "");
    expect(traceOptions("endpoint", q, href, [{ value: "GET /orders", label: "GET /orders" }])).toEqual([{ value: "GET /orders", label: "GET /orders", on: false, href: expect.stringContaining("path=/orders") }]);
  });

  it("types a service or a span name", () => {
    expect(isTyped("spanName")).toBe(true);
    expect(isTyped("service")).toBe(true);
    expect(isTyped("endpoint")).toBe(false);
  });

  it("clears the added filters and keeps the page filters", () => {
    const q = parseTracesQuery({ app: APP, range: "7d", method: "GET", path: "/orders", status: "error" }, "production");
    const out = withoutFilters(q);
    expect([out.app, out.range, out.env, out.path, out.outcome]).toEqual([APP, "7d", "production", "", ""]);
  });
});
