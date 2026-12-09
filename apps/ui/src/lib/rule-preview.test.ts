import { describe, expect, it } from "vitest";
import { METRICS, checkRuleDraft, draftSummary, draftThreshold, newRuleDraft, withMetric } from "./alerts";
import type { TrafficPoint } from "./identity";
import type { InstanceEvent, ResourcePoint } from "./identity";
import { breachCount, breachText, breachedBuckets, closestEnvironment, environmentWarning, eventBuckets, hasPreview, previewSeries, previewSource, previewValues, resourcePoints, aiValue } from "./rule-preview";

const pt = (requests: number, client_errors = 0, server_errors = 0, p95_ms = 0): TrafficPoint => ({ ts: "2026-11-16T00:00:00Z", requests, client_errors, server_errors, p95_ms });

describe("metric defaults (#982)", () => {
  it("gives every metric a default condition and threshold", () => {
    const by = Object.fromEntries(METRICS.map((m) => [m.value, `${m.defaultCondition} ${m.defaultThreshold}`]));
    expect(by.errors).toBe("gt 10");
    expect(by.server_error_rate).toBe("gt 0.05");
    expect(by.p95).toBe("gt 1000");
    expect(by.apdex).toBe("lt 0.85");
    expect(by.traffic).toBe("lt 1");
    for (const m of METRICS) expect(checkRuleDraft(withMetric({ ...newRuleDraft("a", "production"), name: "x" }, m.value, false)).ok).toBe(true);
  });

  it("applies the defaults on a metric change until the threshold is touched", () => {
    const d = newRuleDraft("a", "production");
    expect([d.metric, d.condition, d.threshold]).toEqual(["error_rate", "gt", "5"]);
    const p95 = withMetric(d, "p95", false);
    expect([p95.metric, p95.condition, p95.threshold]).toEqual(["p95", "gt", "1000"]);
    const apdex = withMetric(p95, "apdex", false);
    expect([apdex.condition, apdex.threshold]).toEqual(["lt", "0.85"]);
    expect(withMetric(d, "server_error_rate", false).threshold).toBe("5");
    // Touched: only the metric changes.
    const typed = { ...d, threshold: "2", condition: "gte" as const };
    expect(withMetric(typed, "p95", true)).toEqual({ ...typed, metric: "p95" });
  });

  it("reads the draft threshold in API units and summarises the draft", () => {
    expect(draftThreshold({ metric: "error_rate", threshold: "5" })).toBe(0.05);
    expect(draftThreshold({ metric: "p95", threshold: "800" })).toBe(800);
    expect(draftThreshold({ metric: "p95", threshold: "abc" })).toBeNull();
    expect(draftSummary(newRuleDraft())).toBe("Error rate (4xx + 5xx) > 5.0% over 5 min");
    expect(draftSummary(withMetric(newRuleDraft(), "p95", false))).toBe("p95 response time > 1 s over 5 min");
    expect(draftSummary({ ...newRuleDraft(), threshold: "" })).toBe("");
  });
});

describe("preview", () => {
  it("charts only the metrics the timeseries carries", () => {
    expect(hasPreview("error_rate")).toBe(true);
    expect(hasPreview("p95")).toBe(true);
    expect(hasPreview("apdex")).toBe(false);
    expect(hasPreview("unique_consumers")).toBe(false);
  });

  it("reads rates per bucket and scales counts to the window", () => {
    const points = [pt(100, 3, 2, 420), pt(0)];
    expect(previewValues("error_rate", points, 1800, 300)).toEqual([0.05, null]);
    expect(previewValues("server_error_rate", points, 1800, 300)).toEqual([0.02, null]);
    expect(previewValues("p95", points, 1800, 300)).toEqual([420, null]);
    // 30 min buckets against a 5 min window: a sixth of the bucket.
    expect(previewValues("errors", [pt(600, 30, 30)], 1800, 300)).toEqual([10]);
    expect(previewValues("traffic", [pt(600), pt(0)], 1800, 300)).toEqual([100, 0]);
    expect(previewValues("apdex", points, 1800, 300)).toEqual([]);
  });

  it("counts each run of breaching buckets once", () => {
    const flags = breachedBuckets([0.01, 0.2, 0.3, null, 0.02, 0.5], "gt", 0.05);
    expect(flags).toEqual([false, true, true, false, false, true]);
    expect(breachCount(flags)).toBe(2);
    expect(breachCount(breachedBuckets([1, 1], "gte", 1))).toBe(1);
    expect(breachCount(breachedBuckets([0, 2], "lt", 1))).toBe(1);
    expect(breachText(0)).toBe("Would not have breached in the last 24 hours");
    expect(breachText(1)).toBe("Would have breached once in the last 24 hours");
    expect(breachText(3)).toBe("Would have breached 3 times in the last 24 hours");
  });
});

describe("environment typo", () => {
  it("warns about an environment no traffic was seen from, with the closest known one", () => {
    expect(environmentWarning("prodution", ["production", "staging"])).toBe("No traffic seen from prodution; did you mean production?");
    expect(environmentWarning("stagng", ["production", "staging"])).toBe("No traffic seen from stagng; did you mean staging?");
    expect(environmentWarning("production", ["production"])).toBeNull();
    expect(environmentWarning("", ["production"])).toBeNull();
    expect(environmentWarning("anything", [])).toBeNull();
    expect(closestEnvironment("qa", ["dev", "production"])).toBe("dev");
  });
});

describe("preview sources", () => {
  it("reads each kind of metric from the series that carries it", () => {
    expect(previewSource("error_rate")).toEqual({ kind: "traffic" });
    expect(previewSource("cpu_pct_of_limit")).toEqual({ kind: "resource", metric: "cpu_pct" });
    expect(previewSource("memory_pct_of_limit")).toEqual({ kind: "resource", metric: "mem_pct" });
    expect(previewSource("cpu_throttled_ratio")).toEqual({ kind: "resource", metric: "throttled_ratio" });
    expect(previewSource("event_loop_p99_ms")).toEqual({ kind: "resource", metric: "event_loop_p99" });
    expect(previewSource("restarts")).toEqual({ kind: "events", events: ["restart", "oom", "suspected_oom"] });
    expect(previewSource("oom_kills")).toEqual({ kind: "events", events: ["oom_kill"] });
    for (const m of ["ai_spend_usd", "ai_error_rate", "ai_ttft_p95"] as const) expect(previewSource(m)).toEqual({ kind: "ai" });
  });

  it("has no series for the metrics nothing carries over time", () => {
    for (const m of ["p50", "p75", "apdex", "unique_consumers", "gc_pause_pct", "ai_calls_per_request"] as const) {
      expect(previewSource(m)).toBeNull();
      expect(hasPreview(m)).toBe(false);
    }
    expect(hasPreview("oom_kills")).toBe(true);
    expect(hasPreview("ai_spend_usd")).toBe(true);
  });

  it("turns a resources series into values, keeping gaps", () => {
    const p = (t: string, avg: number | null): ResourcePoint => ({ t, avg, min: avg, max: avg, instances: 1 });
    expect(resourcePoints([p("2026-11-16T00:00:00Z", 91.5), p("2026-11-16T01:00:00Z", null)])).toEqual([
      { ts: "2026-11-16T00:00:00Z", value: 91.5 },
      { ts: "2026-11-16T01:00:00Z", value: null },
    ]);
  });

  it("counts instance events per bucket of the window, matching kinds only", () => {
    const ev = (kind: InstanceEvent["kind"], at: string): InstanceEvent => ({ kind, at, environment: "production", instance_id: "i", container_id: "", pod_name: "", details: null });
    const events = [ev("restart", "2026-11-16T00:10:00Z"), ev("oom", "2026-11-16T00:50:00Z"), ev("oom_kill", "2026-11-16T01:05:00Z"), ev("restart", "2026-11-16T02:30:00Z")];
    const got = eventBuckets(events, ["restart", "oom", "suspected_oom"], "2026-11-16T00:00:00Z", "2026-11-16T03:00:00Z", 3600);
    expect(got.map((b) => b.value)).toEqual([2, 0, 1]);
    expect(got[1].ts).toBe("2026-11-16T01:00:00.000Z");
  });

  it("reads a values series in place, scaling counts to the window", () => {
    const points = [
      { ts: "2026-11-16T00:00:00Z", value: 12 },
      { ts: "2026-11-16T01:00:00Z", value: null },
    ];
    const data = { kind: "values" as const, bucket_seconds: 3600, points };
    expect(previewSeries("cpu_pct_of_limit", data, 300).map((p) => p.value)).toEqual([12, null]);
    // restarts and AI spend are counted per bucket: a 5 min window of an hourly bucket is a twelfth.
    expect(previewSeries("restarts", data, 300).map((p) => p.value)).toEqual([1, null]);
    expect(previewSeries("ai_spend_usd", data, 1800).map((p) => p.value)).toEqual([6, null]);
  });

  it("reads an AI metric off one bucket's overview", () => {
    const none = { calls: 0, cost_nusd: 0, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 };
    const o = { totals: { ...none, calls: 40, cost_nusd: 2_500_000_000 }, errors: 10, ttft_p95_ms: 1800 };
    expect(aiValue("ai_spend_usd", o)).toBe(2.5);
    expect(aiValue("ai_error_rate", o)).toBe(0.25);
    expect(aiValue("ai_ttft_p95", o)).toBe(1800);
    // No calls: spend is a real zero, the rest have nothing to say.
    const empty = { totals: none, errors: 0, ttft_p95_ms: null };
    expect(aiValue("ai_spend_usd", empty)).toBe(0);
    expect(aiValue("ai_error_rate", empty)).toBeNull();
    expect(aiValue("ai_ttft_p95", empty)).toBeNull();
    expect(aiValue("p95", o)).toBeNull();
  });

  it("reads a traffic series as before", () => {
    const data = { kind: "traffic" as const, bucket_seconds: 1800, points: [pt(100, 3, 2, 420), pt(0)] };
    expect(previewSeries("error_rate", data, 300).map((p) => p.value)).toEqual([0.05, null]);
    expect(previewSeries("apdex", data, 300)).toEqual([]);
  });
});

describe("log metrics preview", () => {
  it("reads the logs timeline at the metric's level and scales the count to the window", async () => {
    const { previewSource, isScaledCount } = await import("./rule-preview");
    expect(previewSource("log_errors")).toEqual({ kind: "logs", level: "error" });
    expect(previewSource("log_warnings")).toEqual({ kind: "logs", level: "warning" });
    expect(isScaledCount("log_errors")).toBe(true);
  });
});
