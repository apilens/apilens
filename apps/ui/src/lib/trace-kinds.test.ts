import { describe, expect, it } from "vitest";
import {
  ESTIMATED_DEPS_LABEL,
  NO_SERVICE,
  attributionText,
  depsNotes,
  filterParams,
  hasListFilter,
  parseTracesQuery,
  serviceFills,
  serviceSummary,
  traceBadge,
  traceName,
  tracesHref,
} from "./traces";

describe("trace kind in the URL", () => {
  it("reads ?type= and sends it as the API's kind", () => {
    const q = parseTracesQuery({ type: "job" });
    expect(q.traceKind).toBe("job");
    expect(filterParams(q)).toEqual({ kind: "job" });
    expect(hasListFilter(q)).toBe(true);
    expect(tracesHref("shop", q)).toContain("type=job");
    expect(parseTracesQuery(Object.fromEntries(new URL(tracesHref("shop", q), "http://x").searchParams))).toEqual(q);
  });
  it("drops a kind it does not know and keeps the Dependencies kind apart", () => {
    expect(parseTracesQuery({ type: "nope" }).traceKind).toBe("");
    expect(parseTracesQuery({ tab: "dependencies", kind: "db", type: "job" })).toMatchObject({ kind: "db", traceKind: "job" });
    expect(tracesHref("shop", { tab: "dependencies", traceKind: "job" })).not.toContain("type=");
    expect(filterParams(parseTracesQuery({}))).toEqual({});
  });
});

describe("traceBadge and traceName", () => {
  it("gives a request trace, and a row from an older server, no badge", () => {
    expect(traceBadge({ kind: "request", reason: "" })).toBeNull();
    expect(traceBadge({})).toBeNull();
  });
  it("names a job by its job name", () => {
    expect(traceBadge({ kind: "job", reason: "background_job" })?.label).toBe("Job");
    expect(traceName({ method: "", path: "", root_name: "run", trace_id: "t", job_name: "sync-inventory" })).toBe("sync-inventory");
  });
  it("says only what the stored data says about an unattributed trace", () => {
    expect(traceBadge({ kind: "unattributed", reason: "not_attributed_yet" })).toMatchObject({ label: "Not attributed yet" });
    expect(traceBadge({ kind: "unattributed", reason: "no_request_found" })?.title).toMatch(/^No request found/);
    const unknown = traceBadge({ kind: "unattributed", reason: "" });
    expect(unknown?.label).toBe("Unattributed");
    expect(unknown?.title).not.toMatch(/sampled/i);
  });
});

describe("attributionText", () => {
  const base = { reason: "", job_name: "", method: "", path: "", consumer_id: "", detail_sampled_out: false } as const;
  it("is null from a server that does not say", () => {
    expect(attributionText(undefined)).toBeNull();
  });
  it("names the request, and says so when its detail was sampled out", () => {
    expect(attributionText({ ...base, kind: "request", method: "GET", path: "/orders/{id}" })).toEqual({ label: "Request trace", name: "GET /orders/{id}", note: "" });
    expect(attributionText({ ...base, kind: "request", method: "GET", path: "/x", detail_sampled_out: true })?.note).toMatch(/sampled its detail out/);
  });
  it("names the job", () => {
    expect(attributionText({ ...base, kind: "job", reason: "background_job", job_name: "sync" })).toMatchObject({ label: "Job trace", name: "sync" });
  });
  it("gives each stored reason its sentence and invents none", () => {
    expect(attributionText({ ...base, kind: "unattributed", reason: "no_request_found" })?.note).toMatch(/^No request found/);
    expect(attributionText({ ...base, kind: "unattributed", reason: "not_attributed_yet" })?.note).toMatch(/^Not attributed yet/);
    expect(attributionText({ ...base, kind: "unattributed" })?.note).toBe("Its stored data names no request and no job.");
  });
});

describe("depsNotes", () => {
  it("says nothing under an exact summary", () => {
    expect(depsNotes({ estimated: false, truncated: false, spans: 0 })).toEqual([]);
  });
  it("labels an estimate a lower bound, and a cut one twice", () => {
    const one = depsNotes({ estimated: true, truncated: false, spans: 1 });
    expect(one).toHaveLength(1);
    expect(one[0].startsWith(ESTIMATED_DEPS_LABEL)).toBe(true);
    expect(one[0]).toContain("1 stored span.");
    expect(depsNotes({ estimated: true, truncated: true, spans: 40 })).toHaveLength(2);
  });
});

describe("serviceSummary", () => {
  const span = (span_id: string, parent_span_id: string, service_name: string, offset: number, duration_ms: number, status = "ok") => ({
    span_id,
    parent_span_id,
    service_name,
    start: new Date(Date.UTC(2026, 0, 1) + offset).toISOString(),
    duration_ms,
    status,
  });
  it("is empty for one service, or none: nothing to tell apart", () => {
    expect(serviceSummary([])).toEqual([]);
    expect(serviceSummary(null)).toEqual([]);
    expect(serviceSummary([span("a", "", "web", 0, 10), span("b", "a", "web", 1, 5)])).toEqual([]);
  });
  it("counts time once, in the service that did the work", () => {
    // web 0..100 calls api 10..70, which calls db twice (20..40, 30..50: 30 ms covered) and fails once.
    const out = serviceSummary([
      span("w", "", "web", 0, 100),
      span("a", "w", "api", 10, 60),
      span("d1", "a", "db", 20, 20),
      span("d2", "a", "db", 30, 20, "error"),
    ]);
    expect(out.map((s) => [s.service, s.spans, s.errors, s.selfMs])).toEqual([
      ["db", 2, 1, 40],
      ["web", 1, 0, 40],
      ["api", 1, 0, 30],
    ]);
    expect(out.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(out.reduce((n, s) => n + (s.share ?? 0), 0)).toBeCloseTo(1);
  });
  it("clips a child that outlasts its parent and names spans without a service", () => {
    const out = serviceSummary([span("p", "", "web", 0, 10), span("c", "p", "", 5, 50)]);
    expect(out).toMatchObject([
      { service: NO_SERVICE, selfMs: 50 },
      { service: "web", selfMs: 5 },
    ]);
    expect(serviceFills(out).get("")).toBe("tc-fill-app");
    expect(serviceFills(out).get("web")).toBe("tc-fill-db");
  });
  it("has no share when no span took time", () => {
    expect(serviceSummary([span("a", "", "web", 0, 0), span("b", "a", "api", 0, 0)]).map((s) => s.share)).toEqual([null, null]);
  });
});
