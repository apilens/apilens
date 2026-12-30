import { describe, expect, it } from "vitest";
import type { TraceRow, TraceTimeline } from "./identity";
import { shapeSegments } from "./trace-shape";
import { traceStateQuery, traceViewQuery, traceViewState } from "./trace-views";
import { asRequestTimeline, parseTracesQuery, timelineParams, timelineSummary, tracesCsv, tracesJson } from "./traces";

const timeline: TraceTimeline = {
  range: "24h",
  from: "2026-12-30T00:00:00Z",
  to: "2026-12-31T00:00:00Z",
  bucket_seconds: 3600,
  buckets: [
    { ts: "2026-12-30T00:00:00Z", traces: 10, ok: 8, failed: 2 },
    { ts: "2026-12-30T01:00:00Z", traces: 0, ok: 0, failed: 0 },
  ],
  total: 10,
  failed: 2,
  p50_ms: 4.2,
  p95_ms: 99.6,
};

describe("the trace timeline", () => {
  it("draws on Explore's chart: OK as success, failed as error", () => {
    const t = asRequestTimeline(timeline);
    expect(t.bucket_seconds).toBe(3600);
    expect(t.buckets?.[0]).toEqual({ ts: "2026-12-30T00:00:00Z", requests: 10, successful: 8, client_errors: 0, server_errors: 2 });
  });

  it("sums up as traces, the failed share and p95", () => {
    expect(timelineSummary(timeline)).toEqual([
      { n: "10", word: "traces" },
      { n: "20%", word: "failed" },
      { n: "100 ms", word: "p95" },
    ]);
    expect(timelineSummary({ ...timeline, total: 0, failed: 0 })).toEqual([{ n: "0", word: "traces" }]);
    expect(timelineSummary({ ...timeline, p95_ms: 0.4 })[2]).toEqual({ n: "<1 ms", word: "p95" });
  });

  it("reads every filter but the status", () => {
    const q = parseTracesQuery({ status: "error", app: "0b9f3c2e-1d4a-4c5b-8e6f-7a8b9c0d1e2f", min: "100", sort: "slowest" }, "production");
    const p = timelineParams(q);
    expect(p).not.toHaveProperty("status");
    expect(p).not.toHaveProperty("sort");
    expect(p).toMatchObject({ app: "0b9f3c2e-1d4a-4c5b-8e6f-7a8b9c0d1e2f", env: "production", min_duration_ms: 100 });
  });
});

describe("trace export", () => {
  const row = {
    trace_id: "t1",
    start: "2026-12-30T00:00:00Z",
    duration_ms: 12,
    spans: 3,
    errors: 0,
    has_root: true,
    root_name: "POST /orders",
    root_status_code: 201,
    kind: "request",
    method: "POST",
    path: "/orders",
    consumer_id: "acme, inc",
    environment: "production",
    services: ["orders", "inventory"],
    db_calls: 2,
    db_ms: 3,
    http_calls: 1,
    http_ms: 4,
  } as TraceRow;

  it("writes CSV with a header, quoting and services space-separated", () => {
    const lines = tracesCsv([row]).trim().split("\r\n");
    expect(lines[0].startsWith("trace_id,start,duration_ms")).toBe(true);
    expect(lines[1]).toContain('"acme, inc"');
    expect(lines[1]).toContain("orders inventory");
  });

  it("writes JSON with services as a list", () => {
    expect(JSON.parse(tracesJson([row]))[0]).toMatchObject({ trace_id: "t1", services: ["orders", "inventory"] });
  });
});

describe("saved views of Traces", () => {
  it("keeps the page's state, only what Traces knows", () => {
    const q = parseTracesQuery({ range: "7d", app: "0b9f3c2e-1d4a-4c5b-8e6f-7a8b9c0d1e2f", status: "error" }, "production");
    const kept = traceStateQuery(q);
    expect(traceViewQuery(`${kept}&view=x&nonsense=1`)).toBe(kept);
    expect(traceViewState({ filter: { query: kept } })).toMatchObject({ range: "7d", app: "0b9f3c2e-1d4a-4c5b-8e6f-7a8b9c0d1e2f", outcome: "error", env: "production" });
  });
});

describe("the timeline cell", () => {
  const span = (id: string, parent: string, service: string, start: number, dur: number) => ({ span_id: id, parent_id: parent, service, app_id: "", kind: "internal", dep_kind: "", name: id, start_ms: start, duration_ms: dur, error: false });

  it("colours each moment by the deepest span running, and leaves gaps empty", () => {
    const segs = shapeSegments([span("root", "", "orders", 0, 100), span("db", "root", "orders-db", 10, 20), span("call", "root", "inventory", 50, 30)], 120);
    expect(segs.map((s) => [s.from, s.to, s.span?.span_id ?? null])).toEqual([
      [0, 10 / 120, "root"],
      [10 / 120, 30 / 120, "db"],
      [30 / 120, 50 / 120, "root"],
      [50 / 120, 80 / 120, "call"],
      [80 / 120, 100 / 120, "root"],
      [100 / 120, 1, null],
    ]);
  });

  it("treats a span whose parent is not stored as a root", () => {
    const segs = shapeSegments([span("a", "missing", "x", 0, 10), span("b", "a", "y", 2, 2)], 10);
    expect(segs.map((s) => s.span?.span_id)).toEqual(["a", "b", "a"]);
  });

  it("reads neighbouring spans of one service as one stretch", () => {
    const segs = shapeSegments([span("root", "", "orders", 0, 100), span("q1", "root", "orders", 10, 20), span("q2", "root", "orders", 30, 20)], 100);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ from: 0, to: 1 });
  });

  it("is empty without spans", () => {
    expect(shapeSegments([], 10)).toEqual([]);
  });
});
