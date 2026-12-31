import { describe, expect, it } from "vitest";
import type { LightLog, LightSpan, LogDetail, LogRow } from "./identity";
import { errorWords, exceptionAbove, linkTarget, logFacts, looseReason, otherAttributes } from "./span-details";
import { buildTree } from "./trace-tree";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const OTHER = "0af7651916cd43dd8448eb211c80319c";
const id = (n: number) => n.toString(16).padStart(16, "0");
const span = (n: number, parent: number, more: Partial<LightSpan> = {}): LightSpan => ({
  span_id: id(n), parent_span_id: parent ? id(parent) : "", name: `span ${n}`, kind: "internal", service_name: "api", start: "2026-12-27T14:58:13Z", duration_ms: 5, status: "ok", status_code: 0, dep_kind: "", has_exception: false, ...more,
});
const treeOf = (...spans: LightSpan[]) => buildTree({ spans, logs: [], spans_truncated: false });
const FAILED = { status: "error" };
const RAISED = { status: "error", has_exception: true };

describe("linkTarget", () => {
  it("1. leads to a loaded span, says when one is not shown, and to another trace", () => {
    const tree = treeOf(span(1, 0), span(2, 1));
    const to = (trace_id: string, n: number) => linkTarget({ trace_id, span_id: id(n) }, TRACE, tree);
    expect(to(TRACE, 2)).toEqual({ to: "span", spanId: id(2), name: "span 2" });
    expect(to(TRACE, 1)).toEqual({ to: "span", spanId: id(1), name: "span 1" });
    expect(to(TRACE, 9)).toEqual({ to: "not-shown", spanId: id(9) });
    expect(to(OTHER, 9)).toEqual({ to: "trace", traceId: OTHER, spanId: id(9) });
    // The same span id in another trace is another span.
    expect(to(OTHER, 2)).toEqual({ to: "trace", traceId: OTHER, spanId: id(2) });
  });
});

describe("exceptionAbove", () => {
  it("2. finds an exception above a parent without one", () => {
    expect(exceptionAbove(treeOf(span(1, 0, RAISED), span(2, 1), span(3, 2, FAILED)), id(3))).toEqual({ id: id(1), name: "span 1" });
  });

  it("3. takes the nearest", () => {
    expect(exceptionAbove(treeOf(span(1, 0, RAISED), span(2, 1, RAISED), span(3, 2, FAILED)), id(3))?.id).toBe(id(2));
  });

  it("4. says nothing without a failure, with an own exception, and when none is above", () => {
    const tree = treeOf(span(1, 0, RAISED), span(2, 1), span(3, 1, RAISED), span(4, 0, FAILED), span(5, 99, FAILED));
    expect([2, 3, 4, 5, 77].map((n) => exceptionAbove(tree, id(n)))).toEqual([null, null, null, null, null]);
  });

  it("5. walks a chain of 10,000 spans", () => {
    const chain = Array.from({ length: 10_000 }, (_, i) => span(i + 1, i, i === 0 ? RAISED : i === 9_999 ? FAILED : {}));
    expect(exceptionAbove(treeOf(...chain), id(10_000))?.id).toBe(id(1));
  });
});

describe("a log", () => {
  it("6. lists the facts it has", () => {
    const facts = (code: LogDetail["code"], logger_name = "", release = "") => logFacts({ log: { timestamp: "2026-12-27T14:58:15.15Z", logger_name } as LogRow, code, release }, "UTC");
    const time = ["Time", "Dec 27, 2026, 14:58:15.150 UTC"];
    expect(facts({ file: "/app/charges.py", line: 71, function: "create" }, "charges", "v2.4.0")).toEqual([time, ["Logger", "charges"], ["Code", "/app/charges.py:71 in create"], ["Release", "v2.4.0"]]);
    expect(facts(null)).toEqual([time]);
    expect(facts({ file: "/app/charges.py", line: 0, function: "create" })).toEqual([time, ["Code", "/app/charges.py in create"]]);
    expect(facts({ file: "/app/charges.py", line: 71, function: "" })).toEqual([time, ["Code", "/app/charges.py:71"]]);
    expect(facts({ file: "", line: 0, function: "create" })).toEqual([time, ["Code", "create"]]);
  });

  it("6b. says what an exception view leaves out of an error log", () => {
    const words = (message: string, attributes: Record<string, string> | null, payload = "") => errorWords({ log: { message } as LogRow, attributes, payload });
    const raised = { "exception.type": "CardError", "exception.message": "declined" };
    expect(words("CardError: declined", raised, "Traceback\nCardError: declined")).toBe("");
    expect(words("CardError: declined", raised)).toBe("");
    expect(words("CardError: declined", { ...raised, "log.message": "could not charge card 42" }, "Traceback\nCardError: declined")).toBe("could not charge card 42");
    // Without a payload the view shows the message; another payload takes its place.
    expect(words("charge failed", null)).toBe("");
    expect(words("charge failed", {}, '{"charge":"ch_1"}')).toBe("charge failed");
    // A stack trace names files and functions: a word found there is not the message.
    const trace = 'Traceback (most recent call last):\n  File "/app/refund.py", line 9, in refund\n    pay()\nCardError: declined';
    expect(words("CardError: declined", { ...raised, "log.message": "refund" }, trace)).toBe("refund");
    expect(words("CardError: declined", raised, trace)).toBe("");
    expect(words("CardError: declined", null, trace)).toBe("");
    expect(words("CardError: \nInvalid call:\n\nno card", { "exception.type": "CardError", "exception.message": "\nInvalid call:\n\nno card" }, trace)).toBe("");
    // The attribute holds only the start of a long message.
    const long = "x".repeat(900);
    expect(words(`CardError: ${long}`, { "exception.type": "CardError", "exception.message": long.slice(0, 512) }, trace)).toBe(`CardError: ${long}`);

    const other = (attributes: Record<string, string> | null, payload = trace) => otherAttributes({ attributes, payload });
    expect(other({ ...raised, "exception.mechanism": "logging", "exception.handled": "true", "exception.chain_depth": "2", "log.message": "x", "log.logger": "charges", charge: "ch_1" })).toEqual({ "exception.chain_depth": "2", "log.logger": "charges", charge: "ch_1" });
    expect(other({ "exception.handled": "true", "exception.escaped": "false", "exception.stacktrace": "s" })).toEqual({ "exception.escaped": "false", "exception.stacktrace": "s" });
    expect(other({ "exception.escaped": "false", "exception.stacktrace": "s" }, "")).toEqual({});
    expect(other(null)).toEqual({});
  });

  it("7. says why it stands under no span", () => {
    const why = (span_id: string) => looseReason({ span_id } as LightLog);
    expect(why("")).toBe("This log wasn’t written in a span.");
    expect(why(id(9))).toBe("The span this log was written in isn’t among the spans shown.");
  });
});
