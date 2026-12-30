import { describe, expect, it } from "vitest";
import { isPlainClick, listSearch, neighborTrace, openTraceOf, parseOpenTrace, withOpenTrace } from "./trace-drawer";
import { rowHref, spanRowHref } from "./traces";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const ID = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";
const START = "2026-12-30T11:58:13.120Z";

describe("parseOpenTrace", () => {
  it("reads the trace, its start and span", () => {
    expect(parseOpenTrace({ trace: ID, start: START, span: SPAN, env: "prod" }, NOW)).toEqual({ traceId: ID, start: START, span: SPAN });
  });
  it("is null without a trace id or with an invalid one", () => {
    expect(parseOpenTrace({ env: "prod", start: START }, NOW)).toBeNull();
    expect(parseOpenTrace({ trace: "nope" }, NOW)).toBeNull();
    expect(parseOpenTrace({ trace: ID.toUpperCase() }, NOW)).toBeNull();
  });
  it("drops an invalid start or span but keeps the trace", () => {
    expect(parseOpenTrace({ trace: ID, start: "yesterday", span: "x" }, NOW)).toEqual({ traceId: ID, start: "", span: "" });
  });
  it("takes the first of repeated values", () => {
    expect(parseOpenTrace({ trace: [ID, "other"] }, NOW)?.traceId).toBe(ID);
  });
});

describe("listSearch", () => {
  it("leaves out only the drawer's parameters", () => {
    expect(listSearch(`?env=prod&trace=${ID}&start=${encodeURIComponent(START)}&span=${SPAN}&sort=slowest`)).toBe("env=prod&sort=slowest");
    expect(listSearch("env=prod&span_kind=db")).toBe("env=prod&span_kind=db");
    expect(listSearch("")).toBe("");
  });
});

describe("withOpenTrace", () => {
  const list = "/project/shop/traces?env=prod&sort=slowest";
  it("adds the trace after the list's own parameters", () => {
    const href = withOpenTrace(list, { traceId: ID, start: START, span: "" });
    expect(href).toBe(`/project/shop/traces?env=prod&sort=slowest&trace=${ID}&start=${encodeURIComponent(START)}`);
    expect(parseOpenTrace(Object.fromEntries(new URLSearchParams(href.split("?")[1])), NOW)).toEqual({ traceId: ID, start: START, span: "" });
  });
  it("replaces an open trace and its span", () => {
    const open = withOpenTrace(list, { traceId: ID, start: START, span: SPAN });
    const other = "1".repeat(32);
    expect(withOpenTrace(open, { traceId: other, start: "", span: "" })).toBe(`${list}&trace=${other}`);
  });
  it("closes the drawer, leaving the list as it was", () => {
    expect(withOpenTrace(withOpenTrace(list, { traceId: ID, start: START, span: SPAN }), null)).toBe(list);
    expect(withOpenTrace(`/project/shop/traces?trace=${ID}`, null)).toBe("/project/shop/traces");
  });
  it("works on a URL without a search", () => {
    expect(withOpenTrace("/project/shop/traces", { traceId: ID, start: "", span: SPAN })).toBe(`/project/shop/traces?trace=${ID}&span=${SPAN}`);
  });
});

describe("openTraceOf", () => {
  it("reads a row's link as the drawer opens it", () => {
    expect(openTraceOf(rowHref("shop", { trace_id: ID, start: START, duration_ms: 120 }), NOW)).toEqual({ traceId: ID, start: START, span: "" });
    // A trace of a day or more has no start in its link, so neither has the drawer.
    expect(openTraceOf(rowHref("shop", { trace_id: ID, start: START, duration_ms: 86_400_000 }), NOW)).toEqual({ traceId: ID, start: "", span: "" });
    expect(openTraceOf(spanRowHref("shop", { trace_id: ID, span_id: SPAN, first: START }), NOW)).toEqual({ traceId: ID, start: START, span: SPAN });
  });
  it("is null for other links", () => {
    expect(openTraceOf("/project/shop/traces", NOW)).toBeNull();
    expect(openTraceOf(`/project/shop/explore/${ID}`, NOW)).toBeNull();
    expect(openTraceOf("/project/shop/traces/abc", NOW)).toBeNull();
  });
});

describe("isPlainClick", () => {
  const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  it("opens the drawer on a plain click only", () => {
    expect(isPlainClick(click)).toBe(true);
    expect(isPlainClick({ ...click, metaKey: true })).toBe(false);
    expect(isPlainClick({ ...click, ctrlKey: true })).toBe(false);
    expect(isPlainClick({ ...click, shiftKey: true })).toBe(false);
    expect(isPlainClick({ ...click, altKey: true })).toBe(false);
    expect(isPlainClick({ ...click, button: 1 })).toBe(false);
    expect(isPlainClick({ ...click, defaultPrevented: true })).toBe(false);
  });
});

describe("neighborTrace", () => {
  const list = [{ traceId: "a" }, { traceId: "b" }, { traceId: "c" }];
  it("walks the list and stops at its ends", () => {
    expect(neighborTrace(list, "b", 1)?.traceId).toBe("c");
    expect(neighborTrace(list, "b", -1)?.traceId).toBe("a");
    expect(neighborTrace(list, "a", -1)).toBeNull();
    expect(neighborTrace(list, "c", 1)).toBeNull();
    expect(neighborTrace(list, "z", 1)).toBeNull();
  });
});
