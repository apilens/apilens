import { afterEach, describe, expect, it, vi } from "vitest";
import type { LightLog, LightSpan, RequestDeps, TracePerformanceFinding, TraceRequest, TraceSummary } from "./identity";
import { askTrace, findingBadge, findingText, matchText, needsWholeTrace, noticeTexts, onlyRequest, onlyRequestText, parseTraceLink, requestHref, traceApi, traceBadge, traceDuration, traceFacts, traceNotices, traceTitle } from "./trace";

const ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const NOW = Date.parse("2026-12-29T12:00:00Z");
const deps = (extra: Partial<RequestDeps> = {}): RequestDeps => ({
  estimated: false, truncated: false, spans: 0,
  groups: [
    { kind: "db", system: "postgresql", target: "payments", operation: "SELECT", calls: 3, errors: 0, total_ms: 41, max_ms: 20 },
    { kind: "db", system: "postgresql", target: "ledger", operation: "INSERT", calls: 1, errors: 0, total_ms: 20, max_ms: 20 },
    { kind: "http", system: "http", target: "bank", operation: "POST", calls: 1, errors: 0, total_ms: 96, max_ms: 96 },
  ],
  ...extra,
});
const request = (extra: Partial<TraceRequest> = {}): TraceRequest => ({
  id: "cmVx", span_id: "00f067aa0ba902b7", method: "POST", path: "/v1/charges", status_code: 200, timestamp: "2026-12-27T14:58:13Z", response_time_ms: 184, consumer_id: "acme-mobile", environment: "production", sampled: false, deps: deps(), ...extra,
});
const summary = (extra: Partial<TraceSummary> = {}): TraceSummary => ({
  trace_id: ID, start: "2026-12-27T14:58:13Z", duration_ms: 2410, status: "error", spans: 38, errors: 3, logs: 2, has_root: true, root_name: "POST /v1/charges", root_status_code: 500,
  environment: "production", services: ["ledger", "payments-api"], db_calls: 26, db_ms: 1080, http_calls: 2, http_ms: 895, requests: [request({ status_code: 500 })],
  attribution: { kind: "request", reason: "", job_name: "", method: "POST", path: "/v1/charges", consumer_id: "acme-mobile", detail_sampled_out: false },
  performance_issues: [], range_limited: false, ...extra,
});
const attribution = (extra: Partial<TraceSummary["attribution"]>) => ({ ...summary().attribution, ...extra });
const JOB = summary({ requests: [], root_name: "run", root_status_code: 0, errors: 0, attribution: attribution({ kind: "job", job_name: "send-invoices", method: "", path: "", consumer_id: "" }) });
const NO_SPANS = { spans: 0, errors: 0, logs: 0, has_root: false, root_name: "", root_status_code: 0, services: [], db_calls: 0, db_ms: 0, http_calls: 0, http_ms: 0 };
const SAMPLED = summary({ ...NO_SPANS, duration_ms: 184, requests: [request()], attribution: attribution({ detail_sampled_out: true }) });
const LOGS_ONLY = summary({ ...NO_SPANS, logs: 4, duration_ms: 0, requests: [], attribution: attribution({ kind: "unattributed", method: "", path: "", consumer_id: "" }) });

const light = (spans: number, logs: number, extra: object = {}) => ({
  spans: Array.from({ length: spans }, () => ({ parent_span_id: "" }) as LightSpan), logs: Array.from({ length: logs }, () => ({}) as LightLog), spans_truncated: false, logs_truncated: false, range_limited: false, ...extra,
});

describe("the trace link", () => {
  it("13. keeps the start times the API takes", () => {
    const start = (v: string) => parseTraceLink({ start: v }, NOW).start;
    for (const v of ["2026-12-27T14:58:13Z", "2026-12-27T20:28:13+05:30", "2026-12-27T14:58:13.123456789Z"]) expect(start(v)).toBe(v);
    for (const v of ["2026-02-30T10:00:00Z", "1999-12-31T23:59:59Z", "2026-12-31T12:00:00Z", `2026-12-27T14:58:13.${"1".repeat(20)}Z`, "yesterday", "2026-12-27"]) expect(start(v), v).toBe("");
    expect(`2026-12-27T14:58:13.${"1".repeat(20)}Z`).toHaveLength(41);
  });

  it("14. keeps a well-formed span id", () => {
    const span = (v: string) => parseTraceLink({ span: v }, NOW).span;
    expect([span("00f067aa0ba902b7"), span("00F067AA0BA902B7"), span("00f067aa0ba902b")]).toEqual(["00f067aa0ba902b7", "", ""]);
    expect(traceApi("shop", ID, "spans", { start: "2026-12-27T20:28:13+05:30", q: "" })).toBe(`/api/projects/shop/traces/${ID}/spans?start=2026-12-27T20%3A28%3A13%2B05%3A30`);
  });
});

describe("the header", () => {
  it("15. names the trace and its status", () => {
    const head = (s: TraceSummary) => [traceTitle(ID, s), traceBadge(s)?.text ?? null];
    expect(head(summary())).toEqual(["POST /v1/charges", "500"]);
    expect(head(summary({ root_status_code: 0 }))).toEqual(["POST /v1/charges", "500"]);
    expect(head(JOB)).toEqual(["send-invoices", "OK"]);
    expect(head({ ...JOB, errors: 1 })).toEqual(["send-invoices", "Failed"]);
    expect(head(summary({ requests: [], root_name: "", root_status_code: 0, errors: 0, attribution: LOGS_ONLY.attribution }))).toEqual(["Trace 4bf92f35…0e4736", "OK"]);
    expect(head(summary({ has_root: false }))).toEqual(["POST /v1/charges", null]);
    expect(head(SAMPLED)).toEqual(["POST /v1/charges", "200"]);
    expect(head({ ...SAMPLED, logs: 3 })).toEqual(["POST /v1/charges", "200"]);
    expect(head(LOGS_ONLY)).toEqual(["Trace 4bf92f35…0e4736", null]);
    expect(traceTitle(ID, null)).toBe("Trace 4bf92f35…0e4736");
  });

  it("16. lists the facts, and never a missing total as 0", () => {
    const facts = (s: TraceSummary) => Object.fromEntries(traceFacts(s, "UTC").map((f) => [f.label, f.value]));
    expect(traceFacts(summary(), "UTC").map((f) => [f.label, f.value])).toEqual([
      ["Duration", "2.41 s"], ["Spans", "38"], ["Failed spans", "3"], ["Database", "1.08 s, 26 calls"], ["HTTP", "895 ms, 2 calls"], ["Services", "ledger, payments-api"], ["Consumer", "acme-mobile"], ["Environment", "production"], ["Started", "27 Dec 14:58:13"], ["Trace ID", "4bf92f35…0e4736"],
    ]);
    expect(traceFacts(summary(), "UTC").find((f) => f.label === "Trace ID")?.title).toBe(ID);
    expect(facts(summary({ has_root: false, db_calls: 0, db_ms: 0 }))).toMatchObject({ Duration: "≥ 2.41 s", Database: "–" });
    expect(facts(SAMPLED)).toEqual({ Duration: "184 ms", Database: "61 ms, 4 calls", HTTP: "96 ms, 1 call", Consumer: "acme-mobile", Environment: "production", Started: "27 Dec 14:58:13", "Trace ID": "4bf92f35…0e4736" });
    expect(facts({ ...SAMPLED, logs: 2 })).toEqual(facts(SAMPLED));
    expect(facts({ ...SAMPLED, requests: [request({ deps: deps({ groups: [] }) })] })).toMatchObject({ Database: "–", HTTP: "–" });
    expect(facts({ ...SAMPLED, requests: [request(), request({ deps: deps({ estimated: true }) })] })).toMatchObject({ Database: "≥ 122 ms, 8 calls", HTTP: "≥ 192 ms, 2 calls" });
    expect(facts({ ...SAMPLED, requests: [request(), request({ deps: null })] })).toMatchObject({ Database: "Not known", HTTP: "Not known" });
    expect(facts(LOGS_ONLY)).toEqual({ Environment: "production", Started: "27 Dec 14:58:13", "Trace ID": "4bf92f35…0e4736" });
    expect([2410, 65_000, 30 * 3_600_000, 0.4].map(traceDuration)).toEqual(["2.41 s", "1 min 5 s", "30 h 0 min", "<1 ms"]);
  });

  it("links to the request in Explore, 5 minutes either side", () => {
    expect(requestHref("shop", request())).toBe("/project/shop/explore?from=2026-12-27T14%3A53%3A13Z&to=2026-12-27T15%3A03%3A13Z&filter=env%3Aeq%3Aproduction&id=cmVx");
  });
});

describe("what is missing", () => {
  const texts = (s: TraceSummary | null, t: ReturnType<typeof light>) => noticeTexts(traceNotices(s, t), s, t, "2026-12-27T14:58:13Z", "UTC");
  const ROOTLESS = "Part of this trace is missing: the span that started it wasn’t stored. Times cover only the spans shown.";
  const LIMITED = "Showing only what was stored within a day of 27 Dec 14:58:13. There may be more.";

  it("17. says each in a sentence, and several together", () => {
    const whole = light(38, 2);
    expect(texts(summary(), whole)).toEqual([]);
    expect(texts(summary({ has_root: false }), whole)).toEqual([ROOTLESS]);
    const cut = light(10_000, 2, { spans_truncated: true });
    expect(texts(summary({ spans: 14_212 }), cut)).toEqual(["This trace is too large to show in full. You’re seeing the first 10,000 of 14,212 spans."]);
    expect(texts(summary({ spans: 14_212, has_root: false }), cut)).toEqual([ROOTLESS, "This trace is too large to show in full. You’re seeing the first 10,000 of 14,212 spans."]);
    expect(texts(summary({ spans: 14_212, logs: 3100 }), light(10_000, 2000, { spans_truncated: true, logs_truncated: true }))).toEqual(["This trace is too large to show in full. You’re seeing the first 10,000 of 14,212 spans and the first 2,000 of 3,100 logs."]);
    expect(texts(summary({ logs: 3100 }), light(38, 2000, { logs_truncated: true }))).toEqual(["This trace is too large to show in full. You’re seeing the first 2,000 of 3,100 logs."]);
    expect(texts(null, cut)).toEqual(["This trace is too large to show in full. You’re seeing the first 10,000 spans."]);
    expect(texts(LOGS_ONLY, light(0, 4))).toEqual(["No spans were stored for this trace. Its logs are listed below."]);
    expect(texts({ ...SAMPLED, logs: 4 }, light(0, 4))).toEqual(["This request was sampled out, so only its logs are shown."]);
    // Near the start time only: a missing root proves nothing, and the totals are not the trace's.
    const near = light(38, 2, { range_limited: true });
    expect(texts(summary({ range_limited: true, has_root: false }), near)).toEqual([LIMITED]);
    expect(texts(summary({ range_limited: true, ...NO_SPANS }), light(38, 2))).toEqual([LIMITED]);
    expect(texts(null, near)).toEqual([LIMITED]);
    expect(texts(summary(), near)).toEqual([]);
    expect(texts(summary({ spans: 40 }), near)).toEqual([LIMITED]);
    // Only logs near the start time, while the spans that the summary counts could not be read.
    expect(texts(summary({ spans: 5 }), light(0, 2, { range_limited: true }))).toEqual([LIMITED]);
    // Without a summary the spans themselves say that no root is there.
    const child = { ...light(1, 0), spans: [{ parent_span_id: "00f067aa0ba902b7" } as LightSpan] };
    expect(texts(null, child)).toEqual([ROOTLESS]);
  });

  it("18. reads the whole trace only when a full summary counts more than was loaded", () => {
    const near = (extra: object = {}) => light(38, 2, { range_limited: true, ...extra });
    expect(needsWholeTrace(summary(), near())).toBe(false);
    expect(needsWholeTrace(summary({ spans: 39 }), near())).toBe(true);
    expect(needsWholeTrace(summary({ logs: 3 }), near())).toBe(true);
    expect(needsWholeTrace(summary(), near({ spans_truncated: true }))).toBe(true);
    expect(needsWholeTrace(summary(), near({ logs_truncated: true }))).toBe(true);
    expect(needsWholeTrace(summary({ spans: 39, range_limited: true }), near())).toBe(false);
    expect(needsWholeTrace(null, near({ spans_truncated: true }))).toBe(false);
    expect(needsWholeTrace(summary({ spans: 39 }), light(38, 2))).toBe(false);
  });

  it("tells a trace that is only a request, and whether its totals are exact", () => {
    expect([SAMPLED, { ...SAMPLED, range_limited: true }, { ...SAMPLED, logs: 1 }, summary(), LOGS_ONLY].map(onlyRequest)).toEqual([true, false, false, false, false]);
    expect(onlyRequestText(SAMPLED)).toBe("This request was sampled out. The totals above are still exact.");
    expect(onlyRequestText({ ...SAMPLED, requests: [request({ deps: deps({ estimated: true }) })] })).toBe("This request was sampled out.");
    expect(onlyRequestText({ ...SAMPLED, requests: [request({ deps: null })] })).toBe("This request was sampled out.");
    expect(onlyRequestText({ ...SAMPLED, requests: Array.from({ length: 20 }, () => request()) })).toBe("This request was sampled out.");
    expect(onlyRequestText({ ...SAMPLED, attribution: attribution({}) })).toBe("No spans were stored for this request.");
  });
});

describe("findings", () => {
  it("19. says what was found and where its badge stands", () => {
    const f = (extra: Partial<TracePerformanceFinding>): TracePerformanceFinding => ({ detector: "n_plus_one_query", issue_id: "", span_id: "call", parent_span_id: "load", calls: 24, total_ms: 452, subject: "SELECT payment_methods", ...extra });
    expect(findingText(f({}), "customer.load_methods")).toEqual({ text: "N+1 query: SELECT payment_methods ran 24 times under customer.load_methods and took 452 ms." });
    expect(findingText(f({}), "").text).toBe("N+1 query: SELECT payment_methods ran 24 times and took 452 ms.");
    expect(findingText(f({ detector: "repeated_http_call", subject: "GET /rates", calls: 11 }), "quote").text).toBe("Repeated call: GET /rates ran 11 times under quote and took 452 ms.");
    expect(findingText(f({ detector: "slow_query", calls: 1, total_ms: 1500 }), "quote").text).toBe("Slow query: SELECT payment_methods took 1.50 s.");
    expect(findingText(f({ detector: "slow_query", calls: 2, total_ms: 3000 }), "quote").text).toBe("Slow query: SELECT payment_methods ran 2 times under quote and took 3.00 s.");
    const subject = "x".repeat(512);
    expect(findingText(f({ subject }), "")).toEqual({ text: `N+1 query: ${"x".repeat(120)}… ran 24 times and took 452 ms.`, title: subject });
    const badge = (extra: Partial<TracePerformanceFinding>, loaded = true) => Object.values(findingBadge(f(extra), () => loaded));
    expect(badge({})).toEqual(["load", "24 spans, N+1"]);
    expect(badge({}, false)).toEqual(["call", "24 spans, N+1"]);
    expect(badge({ detector: "repeated_http_call", calls: 11 })).toEqual(["load", "11 repeated calls"]);
    expect(badge({ detector: "slow_query", calls: 1 })).toEqual(["call", "Slow query"]);
    expect(badge({ detector: "slow_query", calls: 2 })).toEqual(["call", "Slow query"]);
  });
});

describe("askTrace", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("20. tells data, not stored, failed, signed out and cancelled apart", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
    const ask = (signal = new AbortController().signal) => askTrace("/api/x", signal);
    answer(200, { ok: true, summary: 1 });
    expect(await ask()).toEqual({ ok: true, summary: 1 });
    answer(404, { ok: false, code: "not_found" });
    expect(await ask()).toBe("missing");
    answer(503, { ok: false, code: "unavailable" });
    expect(await ask()).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    expect(await ask()).toBeNull();
    answer(401, { ok: false, code: "session_expired", next: "/sign-in?reason=session_expired" });
    expect(await ask()).toBeUndefined();
    expect(assign).toHaveBeenCalledWith("/sign-in?reason=session_expired");
    answer(401, { error: "unauthenticated" });
    expect(await ask()).toBeUndefined();
    expect(assign).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenLastCalledWith("/sign-in?reason=session_expired");
    const stop = new AbortController();
    stop.abort();
    answer(200, { ok: true });
    expect(await ask(stop.signal)).toBeUndefined();
  });
});

describe("the search's count", () => {
  it("21. counts the matches in the list, and says when there are others", () => {
    expect([matchText(1, 1, 1), matchText(2, 24, 24), matchText(1, 1000, 3412), matchText(0, 0, 12), matchText(0, 0, 0)]).toEqual(["1 of 1", "2 of 24", "1 of 1,000, 3,412 match", "12 match, past the spans shown", "No spans match"]);
  });
});
