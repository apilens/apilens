import { describe, expect, it } from "vitest";
import type { LightLog, LightSpan, TraceSpanEvent } from "./identity";
import { parseException } from "./stack-trace";
import { exceptionAbove, exceptionTitle, hasFailedChild, lostException, shownFrames, spanExceptions } from "./trace-span";
import { buildTree } from "./trace-tree";

const log = (id: string, timestamp: string, message: string, exception = true): LightLog => ({ id, span_id: "s", timestamp, level: "ERROR", message, message_truncated: false, exception });
const event = (time: string, type = "", message = "", stack = ""): TraceSpanEvent => ({ time, name: "exception", attributes: { ...(type && { "exception.type": type }), ...(message && { "exception.message": message }), ...(stack && { "exception.stacktrace": stack }) } });
const T = "2026-12-27T14:58:14.486";

describe("spanExceptions", () => {
  it("26. joins a log and an event of the same millisecond, and tells an SDK's log", () => {
    const sdk = spanExceptions({ span_id: "s", events: [] }, [log("l1", `${T}123Z`, "CardDeclinedError: card_declined"), log("l2", `${T}Z`, "retrying", false)]);
    expect(sdk).toEqual([{ source: "log", time: `${T}123Z`, type: "", message: "CardDeclinedError: card_declined", logId: "l1", stack: "", onRequest: true }]);
    const only = spanExceptions({ span_id: "s", events: [event(`${T}Z`, "ValueError", "bad", "stack"), { time: `${T}Z`, name: "retry", attributes: null }] }, []);
    expect(only).toEqual([{ source: "event", time: `${T}Z`, type: "ValueError", message: "bad", logId: "", stack: "stack", onRequest: false }]);
    const both = spanExceptions({ span_id: "s", events: [event(`${T}900Z`, "ValueError", "bad")] }, [log("l1", `${T}100Z`, "ValueError: bad")]);
    expect(both).toEqual([{ source: "log", time: `${T}100Z`, type: "ValueError", message: "bad", logId: "l1", stack: "", onRequest: false }]);
    expect([...sdk, ...only, ...both].map(exceptionTitle)).toEqual(["CardDeclinedError: card_declined", "ValueError: bad", "ValueError: bad"]);
    expect(spanExceptions({ span_id: "other", events: null }, [log("l1", `${T}Z`, "x")])).toEqual([]);
    // The Python exporter can send neither a type nor a message. The log then has a placeholder.
    expect(spanExceptions({ span_id: "s", events: [event(`${T}Z`)] }, [log("l1", `${T}Z`, "exception")]).map(exceptionTitle)).toEqual(["Exception"]);
    expect(spanExceptions({ span_id: "s", events: [{ time: `${T}Z`, name: "exception", attributes: null }] }, []).map(exceptionTitle)).toEqual(["Exception"]);
  });

  it("27. lists two exceptions by time", () => {
    const two = spanExceptions({ span_id: "s", events: [event("2026-12-27T14:58:15.486Z", "Late")] }, [log("l1", `${T}Z`, "Early")]);
    expect(two.map((e) => [e.source, exceptionTitle(e)])).toEqual([["log", "Early"], ["event", "Late"]]);
    // In one millisecond, each log keeps its own event.
    const wrapped = spanExceptions({ span_id: "s", events: [event(`${T}Z`, "ValueError", "bad"), event(`${T}Z`, "ApiError", "failed")] }, [log("l2", `${T}Z`, "ApiError: failed"), log("l1", `${T}Z`, "ValueError: bad")]);
    expect(wrapped.map((e) => [e.logId, exceptionTitle(e)])).toEqual([["l2", "ApiError: failed"], ["l1", "ValueError: bad"]]);
  });
});

describe("a span whose exception stands elsewhere", () => {
  const span = (span_id: string, parent_span_id: string, status = "error", has_exception = false): LightSpan => ({ span_id, parent_span_id, name: `name ${span_id}`, kind: "", service_name: "", start: `${T}Z`, duration_ms: 1, status, status_code: 0, dep_kind: "", has_exception });
  const tree = (...spans: LightSpan[]) => buildTree({ spans, logs: [], spans_truncated: false });

  it("28. names the nearest parent that has it", () => {
    const root = span("root", "", "error", true);
    expect(exceptionAbove(tree(root, span("child", "root")), "child")).toEqual({ id: "root", name: "name root" });
    expect(exceptionAbove(tree(root, span("mid", "root"), span("child", "mid")), "child")).toEqual({ id: "root", name: "name root" });
    expect(exceptionAbove(tree(root, span("mid", "root", "error", true), span("child", "mid")), "child")?.id).toBe("mid");
    expect(exceptionAbove(tree(span("root", ""), span("child", "root")), "child")).toBeNull();
    // Not for a span that has its own, or that did not fail.
    expect(exceptionAbove(tree(root, span("child", "root", "error", true)), "child")).toBeNull();
    expect(exceptionAbove(tree(root, span("child", "root", "ok")), "child")).toBeNull();
    expect([hasFailedChild(tree(root, span("child", "root")), "root"), hasFailedChild(tree(root, span("child", "root", "ok")), "root")]).toEqual([true, false]);
  });

  it("29. says that a log past the limit has the exception", () => {
    const text = "An exception is stored for this span, but its log is past the first 2,000.";
    const found = spanExceptions({ span_id: "s", events: [] }, [log("l1", `${T}Z`, "x")]);
    expect([lostException(true, []), lostException(true, found), lostException(false, [])]).toEqual([text, "", ""]);
  });
});

describe("shownFrames", () => {
  const python = (...files: string[]) => parseException(["Traceback (most recent call last):", ...files.flatMap((f, i) => [`  File "${f}", line ${i + 1}, in f${i}`, "    run()"]), "ValueError: bad"].join("\n"));
  const lib = "/usr/lib/python3.12/site-packages/httpx.py";

  it("shows at most 5 of the app's frames, latest first, else the one that raised it", () => {
    expect(shownFrames(python("a.py", "b.py", lib)).map((f) => f.file)).toEqual(["b.py", "a.py"]);
    expect(shownFrames(python("1.py", "2.py", "3.py", "4.py", "5.py", "6.py")).map((f) => f.file)).toEqual(["6.py", "5.py", "4.py", "3.py", "2.py"]);
    expect(shownFrames(python(lib, `${lib}x`)).map((f) => f.file)).toEqual([`${lib}x`]);
    expect(shownFrames(parseException("no trace"))).toEqual([]);
  });
});
