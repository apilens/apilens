import { describe, expect, it } from "vitest";
import {
  errorSummary,
  exportFileName,
  leadSection,
  neighborId,
  offsetText,
  queryPairs,
  rangeKeys,
  sameWindow,
  timelineOrigin,
  aiSpanRole,
  timelineSteps,
  toCsv,
  toJson,
  windowAround,
} from "./explore-detail";
import type { LlmCall, RequestRow, TraceLog, TraceSpan } from "./identity";

const req = (code: number, body = "", errors: { loc: string; msg: string; type: string }[] | null = null) => ({ status_code: code, response_body: body, validation_errors: errors });

describe("leadSection", () => {
  it("leads with validation, then the exception, then the response body", () => {
    expect(leadSection(req(422, "{}", [{ loc: "body.qty", msg: "must be positive", type: "value_error" }]), true)).toBe("validation");
    expect(leadSection(req(500, "oops"), true)).toBe("exception");
    expect(leadSection(req(404, '{"error":"not found"}'), false)).toBe("response");
    expect(leadSection(req(404, "  "), false)).toBe("summary");
    expect(leadSection(req(200, "{}"), false)).toBe("summary");
  });
});

describe("errorSummary", () => {
  it("names the reason, the first validation message and the start of the body", () => {
    const s = errorSummary(req(422, "x".repeat(400), [{ loc: "body.qty", msg: "must be positive", type: "value_error" }]), null);
    expect(s).toEqual({ title: "422 Unprocessable Content", detail: "body.qty: must be positive", body: "x".repeat(300), more: true });
    expect(errorSummary(req(500, "boom"), { type: "ValueError", message: "bad" })).toEqual({ title: "500 Internal Server Error", detail: "ValueError: bad", body: "boom", more: false });
    expect(errorSummary(req(200, "ok"), null)).toBeNull();
  });
});

describe("timelineSteps", () => {
  const span = (start: string, status = "ok", code = 0) => ({ span_id: start, parent_span_id: "", name: "db", kind: "", service_name: "", start, duration_ms: 3, status, status_code: code, status_message: "", attributes: null, events: null, links: null }) as TraceSpan;
  const log = (timestamp: string, level: string) => ({ timestamp, level, message: "m", logger_name: "", span_id: "", payload: "", attributes: null }) as TraceLog;
  it("puts spans and logs on one rail with offsets from the request", () => {
    const steps = timelineSteps([span("2026-11-05T10:00:00.020Z", "error")], [log("2026-11-05T10:00:00.005Z", "WARNING"), log("2026-11-05T10:00:00.020Z", "error")], "2026-11-05T10:00:00.000Z");
    expect(steps.map((s) => [s.kind, s.offset])).toEqual([
      ["log", 5],
      ["span", 20],
      ["log", 20],
    ]);
    expect(steps[0].kind === "log" && steps[0].level).toBe("warn");
    expect(steps[1].kind === "span" && steps[1].failed).toBe(true);
    expect(offsetText(0)).toBe("0 ms");
    expect(offsetText(5.24)).toBe("+5.2 ms");
    expect(offsetText(12.44)).toBe("+12 ms");
    expect(offsetText(-0.8)).toBe("−0.8 ms");
    expect(offsetText(1_404)).toBe("+1.40 s");
    expect(offsetText(12_345)).toBe("+12.3 s");
  });

  it("nests spans under their parent and logs under their span", () => {
    const at = "2026-11-05T10:00:00.000Z";
    const sp = (id: string, parent: string, ms: number) => ({ ...span(`2026-11-05T10:00:00.${String(ms).padStart(3, "0")}Z`), span_id: id, parent_span_id: parent, name: id }) as TraceSpan;
    const lg = (sid: string, ms: number) => ({ ...log(`2026-11-05T10:00:00.${String(ms).padStart(3, "0")}Z`, "info"), span_id: sid, message: `in ${sid}` }) as TraceLog;
    const steps = timelineSteps([sp("db", "root", 30), sp("root", "", 0), sp("llm", "root", 10), sp("orphan", "gone", 5)], [lg("root", 2), lg("db", 31), lg("", 1)], at);
    expect(steps.map((s) => [s.kind === "span" ? s.span.name : s.kind === "log" ? s.log.message : s.llm.request_model, s.depth])).toEqual([
      ["root", 0],
      ["in root", 1],
      ["llm", 1],
      ["db", 1],
      ["in db", 2],
      ["in ", 0],
      ["orphan", 0],
    ]);
  });

  describe("as an agent tree", () => {
    const at = "2026-11-05T10:00:00.000Z";
    const t = (ms: number) => `2026-11-05T10:00:00.${String(ms).padStart(3, "0")}Z`;
    const sp = (id: string, parent: string, ms: number, attributes: Record<string, string> | null = null) => ({ ...span(t(ms)), span_id: id, parent_span_id: parent, name: id, attributes }) as TraceSpan;
    const call = (span_id: string, ms: number, agent_name: string, status = "ok") => ({ span_id, timestamp: t(ms), duration_ms: 10, status, request_model: `m${ms}`, agent_name }) as LlmCall;
    const names = (steps: ReturnType<typeof timelineSteps>) =>
      steps.map((s) => [s.kind === "span" ? `${s.ai ? `${s.ai.role}:${s.ai.name}` : s.span.name}${s.llm ? "+llm" : ""}` : s.kind === "agent" ? `group:${s.agent}` : s.kind === "llm" ? s.llm.request_model : "log", s.depth]);

    it("reads agent, tool and model call off the stored spans' own parents", () => {
      const spans = [
        sp("root", "", 0),
        sp("agent", "root", 5, { "apilens.ai.kind": "agent", "apilens.ai.agent": "planner" }),
        sp("tool", "agent", 20, { "apilens.ai.kind": "tool", "apilens.ai.tool": "search" }),
        sp("gen", "agent", 10, { "apilens.ai.kind": "generation" }),
        sp("gen2", "tool", 25),
      ];
      const steps = timelineSteps(spans, [], at, [call("gen", 10, "planner"), call("gen2", 25, "planner")], { agentTree: true });
      expect(names(steps)).toEqual([
        ["root", 0],
        ["agent:planner", 1],
        ["gen+llm", 2],
        ["tool:search", 2],
        ["gen2+llm", 3],
      ]);
      // Nothing was gathered by name: every call had its span.
      expect(steps.some((s) => s.kind === "agent")).toBe(false);
    });

    it("gathers calls without a stored span under their agent's name, in time order", () => {
      const calls = [call("", 40, "writer"), call("gone", 10, "planner", "error"), call("", 30, "planner"), call("", 20, "")];
      const steps = timelineSteps([], [], at, calls, { agentTree: true });
      expect(names(steps)).toEqual([
        ["group:planner", 0],
        ["m10", 1],
        ["m30", 1],
        ["m20", 0],
        ["group:writer", 0],
        ["m40", 1],
      ]);
      expect(steps[0]).toMatchObject({ kind: "agent", offset: 10, calls: 2, durationMs: 30, failed: true });
      expect(steps[4]).toMatchObject({ kind: "agent", calls: 1, durationMs: 10, failed: false });
    });

    it("is opt-in: without it the calls stay roots and no span is marked", () => {
      const spans = [sp("agent", "", 5, { "apilens.ai.kind": "agent", "apilens.ai.agent": "planner" })];
      const steps = timelineSteps(spans, [], at, [call("", 10, "planner")]);
      expect(steps.map((s) => [s.kind, s.depth])).toEqual([
        ["span", 0],
        ["llm", 0],
      ]);
      expect(steps[0].kind === "span" && steps[0].ai).toBeUndefined();
    });

    it("names an agent or tool span and nothing else", () => {
      expect(aiSpanRole({ attributes: { "apilens.ai.kind": "tool" } })).toEqual({ role: "tool", name: "" });
      expect(aiSpanRole({ attributes: { "apilens.ai.kind": "generation" } })).toBeUndefined();
      expect(aiSpanRole({ attributes: null } as never)).toBeUndefined();
    });
  });
});

describe("timelineOrigin", () => {
  const sp = (id: string, parent: string, ms: number, dur: number) =>
    ({ span_id: id, parent_span_id: parent, name: id, kind: "", service_name: "", start: `2026-11-05T10:00:00.${String(ms).padStart(3, "0")}Z`, duration_ms: dur, status: "ok", status_code: 0, status_message: "", attributes: null, events: null, links: null }) as TraceSpan;
  const spans = [sp("root", "", 0, 100), sp("a", "root", 10, 20), sp("b", "root", 40, 20), sp("c", "root", 70, 20)];
  const requestEnd = "2026-11-05T10:00:00.100Z"; // SDKs stamp the request when it finishes

  it("gives sequential child spans their own offsets from the request's span, not the request's end", () => {
    const origin = timelineOrigin(spans, "root", requestEnd);
    expect(timelineSteps(spans, [], origin).map((s) => s.offset)).toEqual([0, 10, 40, 70]);
  });

  it("falls back to the earliest span, then to the request's time", () => {
    expect(timelineOrigin(spans, "unrecorded", requestEnd)).toBe(spans[0].start);
    expect(timelineOrigin([], "root", requestEnd)).toBe(requestEnd);
  });
});

describe("rows and selection", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  it("walks to neighbours, clamped", () => {
    expect(neighborId(rows, "b", 1)).toBe("c");
    expect(neighborId(rows, "c", 1)).toBe("c");
    expect(neighborId(rows, "a", -1)).toBe("a");
    expect(neighborId(rows, "z", 1)).toBeNull();
  });
  it("selects a range in either order", () => {
    expect(rangeKeys(["a", "b", "c", "d"], "c", "a")).toEqual(["a", "b", "c"]);
    expect(rangeKeys(["a", "b"], "z", "b")).toEqual(["b"]);
  });
});

describe("windows", () => {
  it("opens around a request and on its minute or hour", () => {
    expect(windowAround("2026-11-05T10:00:30Z", 5)).toEqual({ from: "2026-11-05T09:55:30Z", to: "2026-11-05T10:05:30Z" });
    expect(sameWindow("2026-11-05T10:12:30.5Z", "minute")).toEqual({ from: "2026-11-05T10:12:00Z", to: "2026-11-05T10:13:00Z" });
    expect(sameWindow("2026-11-05T10:12:30Z", "hour")).toEqual({ from: "2026-11-05T10:00:00Z", to: "2026-11-05T11:00:00Z" });
    expect(windowAround("nope", 5)).toBeNull();
  });
  it("reads a URL's query", () => {
    expect(queryPairs("/a?x=1&y=a%20b")).toEqual([
      ["x", "1"],
      ["y", "a b"],
    ]);
    expect(queryPairs("/a")).toEqual([]);
  });
});

describe("export", () => {
  const row = { timestamp: "2026-11-05T10:00:00Z", method: "GET", path: "/a", raw_path: '/a?q="x",y', status_code: 200, response_time_ms: 1.5, environment: "prod", consumer_id: "=cmd", consumer_name: "", trace_id: "t", id: "r1" } as RequestRow;
  it("writes CSV with quoting and formula guards", () => {
    const csv = toCsv([row]);
    const [head, line] = csv.split("\r\n");
    expect(head.startsWith("timestamp,method,path,raw_path,status_code")).toBe(true);
    expect(line).toContain('"/a?q=""x"",y"');
    expect(line).toContain("'=cmd");
    expect(csv.endsWith("\r\n")).toBe(true);
  });
  it("writes JSON of the exported columns", () => {
    expect(JSON.parse(toJson([row]))[0]).toMatchObject({ id: "r1", status_code: 200, app_id: null });
  });
  it("names the file", () => {
    expect(exportFileName("shop", "1h", Date.parse("2026-11-05T10:15:00.123Z"), "csv")).toBe("apilens-shop-requests-1h-20261105T101500Z.csv");
    expect(exportFileName("shop", "Nov 5, 10:00 – 11:00", 0, "json")).toBe("apilens-shop-requests-Nov-5-10-00-11-00-19700101T000000Z.json");
  });
});

describe("timelineSteps with LLM calls", () => {
  const at = "2026-11-05T10:00:00.000Z";
  const span = (start: string) => ({ span_id: start, parent_span_id: "", name: "", kind: "", service_name: "", start, duration_ms: 3, status: "ok", status_code: 0, status_message: "", attributes: null, events: null, links: null }) as TraceSpan;
  const sp = (id: string, parent: string, ms: number) => ({ ...span(`2026-11-05T10:00:00.${String(ms).padStart(3, "0")}Z`), span_id: id, parent_span_id: parent, name: id }) as TraceSpan;
  const call = (spanId: string, ms: number, status: "ok" | "error" = "ok") =>
    ({ span_id: spanId, timestamp: `2026-11-05T10:00:00.${String(ms).padStart(3, "0")}Z`, status, request_model: `call-${spanId || ms}`, duration_ms: 50 }) as LlmCall;

  it("puts a call on its span, and a call without a recorded span on its own step", () => {
    const steps = timelineSteps([sp("root", "", 0), sp("http", "root", 10)], [], at, [call("http", 10, "error"), call("", 20), call("gone", 30)]);
    expect(steps.map((s) => [s.kind, s.kind === "span" ? s.span.name : s.kind === "llm" ? s.llm.request_model : "", s.depth])).toEqual([
      ["span", "root", 0],
      ["span", "http", 1],
      ["llm", "call-20", 0],
      ["llm", "call-gone", 0],
    ]);
    const http = steps[1];
    expect(http.kind === "span" && http.llm?.request_model).toBe("call-http");
    // A failed call marks its span failed.
    expect(http.kind === "span" && http.failed).toBe(true);
  });

  it("keeps a second call on the same span as a step of its own", () => {
    const steps = timelineSteps([sp("root", "", 0), sp("http", "root", 10)], [], at, [call("http", 10), call("http", 12)]);
    expect(steps.map((s) => s.kind)).toEqual(["span", "span", "llm"]);
  });

  it("without spans (sampled out) shows only the calls", () => {
    const steps = timelineSteps([], [], at, [call("a", 5), call("b", 1)]);
    expect(steps.map((s) => s.kind === "llm" && s.llm.request_model)).toEqual(["call-b", "call-a"]);
  });
});

