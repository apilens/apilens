import { describe, expect, it } from "vitest";
import { spanChart, spanFilterParams, spanFooter, spanListParams, spanRowHref, spanSummary, spanTimelineParams, spansApi } from "./spans";
import { parseTracesQuery, tracesHref } from "./traces";

const q = parseTracesQuery({ status: "error", dep: "db", service: "orders", name: "SELECT", method: "get", path: "/orders", consumer: "acme", kind: "job", min: "50" }, "production", "spans");

describe("the Spans view's reads", () => {
  it("passes every filter a span can answer, not a trace's type or consumer", () => {
    expect(spanFilterParams(q)).toEqual({ range: "24h", env: "production", service: "orders", name: "SELECT", dep_kind: "db", status: "error", method: "GET", path: "/orders", min_duration_ms: 50 });
    expect(spanTimelineParams(q)).not.toHaveProperty("status");
    expect(spanListParams(q, "abc")).toMatchObject({ sort: "latest", limit: 50, cursor: "abc" });
  });

  it("keeps the page on the Spans path, and the span filters in the URL", () => {
    const href = tracesHref("shop", q);
    expect(href.startsWith("/project/shop/spans?")).toBe(true);
    expect(new URL(href, "http://x").searchParams.get("name")).toBe("SELECT");
    expect(tracesHref("shop", { ...q, rows: "traces" }).startsWith("/project/shop/traces?")).toBe(true);
    expect(spansApi("shop", q, "timeline").startsWith("/api/projects/shop/spans/timeline?")).toBe(true);
  });

  it("opens a span's trace at the span", () => {
    expect(spanRowHref("shop", { trace_id: "t".repeat(32), span_id: "s1", start: "2026-12-30T10:00:00Z" })).toBe(`/project/shop/traces/${"t".repeat(32)}?start=2026-12-30T10%3A00%3A00Z&span=s1`);
  });

  it("draws and sums the chart in spans", () => {
    const t = { range: "1h", from: "a", to: "b", bucket_seconds: 60, buckets: [{ ts: "a", spans: 10, ok: 9, failed: 1 }], total: 10, failed: 1, p50_ms: 3, p95_ms: 86.6 };
    expect(spanChart(t).buckets?.[0]).toEqual({ ts: "a", requests: 10, successful: 9, client_errors: 0, server_errors: 1 });
    expect(spanSummary(t)).toEqual([
      { n: "10", word: "spans" },
      { n: "10%", word: "failed" },
      { n: "87 ms", word: "p95" },
    ]);
    expect(spanFooter(50, 1204)).toBe("Showing 50 of 1,204 stored spans");
  });
});
