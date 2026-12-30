import { describe, expect, it } from "vitest";
import type { TraceSummary } from "@/lib/identity";
import { drawerFacts } from "./header";

const summary: TraceSummary = {
  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", start: "2026-12-27T14:58:13Z", duration_ms: 2410, status: "error", spans: 38, errors: 3, logs: 2, has_root: true, root_name: "POST /v1/charges", root_status_code: 500,
  environment: "production", services: ["ledger", "payments-api"], db_calls: 26, db_ms: 1080, http_calls: 2, http_ms: 895, requests: [],
  attribution: { kind: "request", reason: "", job_name: "", method: "POST", path: "/v1/charges", consumer_id: "acme-mobile", detail_sampled_out: false },
  performance_issues: [], range_limited: false,
};

describe("the trace drawer's facts column", () => {
  it("lists the trace's facts in order, numbers and ids in mono", () => {
    const facts = drawerFacts(summary, "UTC", "copy");
    expect(facts.map((f) => f.label)).toEqual(["Duration", "Spans", "Failed spans", "Logs", "Database", "HTTP", "Services", "Consumer", "Environment", "Started", "Trace ID"]);
    expect(facts.filter((f) => f.mono).map((f) => f.label)).toEqual(["Duration", "Spans", "Failed spans", "Logs", "Database", "HTTP", "Started", "Trace ID"]);
  });

  it("marks failed spans, wraps the trace id and puts its copy button after it", () => {
    const facts = drawerFacts(summary, "UTC", "copy");
    const by = Object.fromEntries(facts.map((f) => [f.label, f]));
    expect(by["Failed spans"].tone).toBe("error");
    expect(by["Trace ID"]).toMatchObject({ wrap: true, after: "copy", value: summary.trace_id });
    expect(facts.filter((f) => f.after !== undefined)).toHaveLength(1);
    expect(drawerFacts({ ...summary, errors: 0 }, "UTC", null).find((f) => f.label === "Failed spans")?.tone).toBeUndefined();
  });
});
